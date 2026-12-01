import { calculateCredits } from '@/domain/credit'
import { calculateMaxTokens } from '@/domain/max-tokens'
import { ok } from '@/domain/result'
import type { ConversationRepository } from '@/usecases/ports/conversation-repository'
import type { LlmClient, LlmError, LlmUsage } from '@/usecases/ports/llm-client'
import type {
  DuplicateReplyError,
  MessageRepository,
  NewUserMessage,
} from '@/usecases/ports/message-repository'
import type { ModelPriceRepository } from '@/usecases/ports/model-price-repository'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { type ConsumptionRepositories, consumeCredits } from './consume-credits'
import { grantMonthlyCredits, type MonthlyGrantRepositories } from './grant-monthly-credits'
import { runDetached } from './run-detached'

// モデルは単一（クライアントからの選択はスコープ外）
export const MODEL = 'fake-model'

// conversation_not_found: 会話が存在しないか、他人の会話（存在を知らせないため区別しない）
// llm_unavailable: LLM のストリームが途中で切れ、応答も usage も得られなかった
// message_in_progress: 同じ client_message_id の送信が生成中で、返せる応答がない
// insufficient_credits: 残高が 0 以下か、残高 ＋ 超過上限で出力を 1 トークンも払えず送信できない（LLM は呼ばない）
// duplicate_reply: 応答の二重保存を DB 制約が止めた（再送の排他をすり抜けたバグなので 500 にする）
// model_price_not_found: モデルの単価が登録されていない（設定の不備なので 500 にする）
// 想定外の DB エラー（接続断など）はここに含めず、例外のまま投げる（最上位で 500 になる）
export type SendMessageError =
  | DuplicateReplyError
  | { type: 'model_price_not_found'; model: string }
  | { type: 'conversation_not_found' }
  | { type: 'llm_unavailable'; cause: LlmError }
  | { type: 'message_in_progress' }
  | { type: 'insufficient_credits' }

// delta を 0 回以上流したあと、done か error のどちらか 1 つで終わる（エラーは throw せず値で返す）
export type SendMessageEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; messageId: string }
  | { type: 'error'; error: SendMessageError }

export type SendMessageInput = NewUserMessage & { userId: string }

type Deps = {
  conversations: ConversationRepository
  messages: MessageRepository
  modelPrices: ModelPriceRepository
  llm: LlmClient
  // 送信前の月次付与と、完了の保存（応答・利用記録・送信の状態・消費）を、それぞれ 1 つの Tx で行う
  tx: TransactionManager<
    { messages: MessageRepository } & MonthlyGrantRepositories & ConsumptionRepositories
  >
}

// 会話の持ち主の確認 → 受付（送信を「生成中」で INSERT）→ 月次付与 → LLM のストリーミング（DB Tx の外）→ 完了の保存
export async function* sendMessage(
  deps: Deps,
  input: SendMessageInput,
): AsyncGenerator<SendMessageEvent> {
  if (!(await deps.conversations.isOwnedBy(input))) {
    yield { type: 'error', error: { type: 'conversation_not_found' } }
    return
  }

  const accepted = await deps.messages.createUserMessage(input)
  if (accepted.ok) {
    yield* runDetached(generateReply(deps, input.userId, accepted.value.id, input.content))
    return
  }
  // 受付の失敗は重複（同じ client_message_id の送信がすでにある）だけ。
  // 種類を足したら、ここが typecheck で止まる（重複として黙って扱わないように）
  accepted.error.type satisfies 'duplicate_client_message'
  yield* handleDuplicate(deps, input)
}

// 同じ client_message_id の送信がすでにあるとき: 状態に応じて 応答を返す / 再生成する / 生成中として拒否する
async function* handleDuplicate(
  deps: Deps,
  input: SendMessageInput,
): AsyncGenerator<SendMessageEvent> {
  const existing = await deps.messages.findByClientMessageId(input)
  if (existing === null) {
    // 衝突した直後に行が消えることはない（削除しない）ため、ここに来たらバグ
    throw new Error('client_message_id が衝突したのに既存の送信が見つかりません')
  }

  if (existing.reply !== null) {
    // 完了済み: LLM を呼ばず、保存済みの応答を 1 つの delta にまとめて返す
    yield { type: 'delta', text: existing.reply.content }
    yield { type: 'done', messageId: existing.reply.id }
    return
  }
  if (existing.status === 'failed') {
    if (await deps.messages.claimFailedForRetry(existing.id)) {
      // 同じ client_message_id は同じ送信なので、保存済みの本文で再生成する（保存したプロンプトと応答を対応させる）
      yield* runDetached(generateReply(deps, input.userId, existing.id, existing.content))
      return
    }
    // 他の再送が先に「生成中」へ戻した
  }
  yield { type: 'error', error: { type: 'message_in_progress' } }
}

async function* generateReply(
  deps: Deps,
  userId: string,
  userMessageId: string,
  prompt: string,
): AsyncGenerator<SendMessageEvent> {
  // 送信の最終状態（完了 / 失敗）の保存を済ませたか（試みたか）
  let settled = false
  // 応答を保存できずに終わるとき、「失敗」を保存してからエラーを返す。
  // 先にエラーを返すと、クライアントがすぐ再送したときにまだ「生成中」で 409 になってしまう。
  // 失敗の保存自体が例外になったときは、その例外を投げる（送信は生成中のまま残り、
  // スコープ外の「生成中のまま残った送信の回収」と同じ扱いになる）
  const fail = async (error: SendMessageError): Promise<SendMessageEvent> => {
    settled = true
    await deps.messages.markFailed(userMessageId)
    return { type: 'error', error }
  }

  try {
    // 生成を始める時点の単価を、完了時の利用記録に固定する
    const price = await deps.modelPrices.findEffective({ model: MODEL, at: new Date() })
    if (price === null) {
      // 単価がないと利用を記録できないので、LLM を呼ぶ前に失敗させる
      yield await fail({ type: 'model_price_not_found', model: MODEL })
      return
    }

    // 送信前に、その月の分を付与してから残高を確かめる（遅延付与 → 残高チェック）
    const granted = await deps.tx.run(async (repos) =>
      ok(await grantMonthlyCredits(repos, { userId, at: new Date() })),
    )
    // 残高は残高行をロックしてから読んだ値なので、コミット中の消費を待ってから判定できる。
    // チェックを通ったあとに別の送信が消費して残高を超えることはありうる（仮押さえなし）。その分は超過ポリシーで扱う
    // 想定内のエラーはない（error は never）ので、この分岐には来ない
    if (!granted.ok)
      throw new Error('送信前の月次付与は Err を返さないはず', { cause: granted.error })
    const { balance } = granted.value
    if (balance <= 0) {
      yield await fail({ type: 'insufficient_credits' })
      return
    }

    let response = ''
    let usage: LlmUsage | null = null
    // 単独の送信で残高が −超過上限 を下回らないよう、払える分だけ出力させる
    const maxTokens = calculateMaxTokens({ balance, price })
    // 1 トークンも払えないなら送信できない（max_tokens: 0 で LLM を呼ぶと、実際の API ではエラーになる）
    if (maxTokens === 0) {
      yield await fail({ type: 'insufficient_credits' })
      return
    }
    for await (const event of deps.llm.stream({ model: MODEL, prompt, maxTokens })) {
      if (event.type === 'delta') {
        response += event.text
        yield event
      }
      if (event.type === 'done') usage = event.usage
      if (event.type === 'error') {
        // 途中までの応答は保存しない（同じ ID で再送すれば再生成できる）
        yield await fail({ type: 'llm_unavailable', cause: event.error })
        return
      }
    }

    // LlmClient は error で終わらなければ必ず done で終わる（usage がないのは実装のバグ）
    if (usage === null) throw new Error('LLM のストリームが done を返さずに終わりました')

    const usageRecord = {
      modelPriceId: price.id,
      ...usage,
      credits: calculateCredits(usage, price),
    }
    // 応答・利用記録の保存と消費を同じ Tx で行う（どちらかだけが残らないように）
    const saved = await deps.tx.run(async ({ messages, ...creditRepositories }) => {
      const completed = await messages.complete({
        userMessageId,
        content: response,
        usage: usageRecord,
      })
      if (!completed.ok) return completed
      await consumeCredits(creditRepositories, {
        userId,
        credits: usageRecord.credits,
        at: new Date(),
      })
      return completed
    })
    if (!saved.ok) {
      yield await fail(saved.error)
      return
    }
    settled = true
    yield { type: 'done', messageId: saved.value.id }
  } finally {
    // 想定外の例外で抜けたときも、生成中のまま残さない。
    // ここで失敗しても元の例外（原因）を隠さないよう、失敗の保存の例外は捨てる
    if (!settled) await deps.messages.markFailed(userMessageId).catch(() => {})
  }
}
