import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilAnyWaitingForLock } from '@test/helpers/lock'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { monthlyGrantPeriod } from '@/domain/monthly-grant'
import { createDb } from '@/infrastructure/db/client'
import { createConversationRepository } from '@/infrastructure/db/conversation-repository'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { createMessageRepository } from '@/infrastructure/db/message-repository'
import { createModelPriceRepository } from '@/infrastructure/db/model-price-repository'
import {
  assistantMessages,
  conversations,
  creditBalances,
  creditGrants,
  creditLedgerEntries,
  modelPrices,
  models,
  usageRecords,
  userMessages,
  users,
} from '@/infrastructure/db/schema'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { FakeLlmClient } from '@/infrastructure/llm/fake-llm-client'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { LlmClient } from '@/usecases/ports/llm-client'
import { MODEL, type SendMessageEvent, type SendMessageInput, sendMessage } from './send-message'

describe('メッセージ送信のクレジット（sendMessage）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡し、LLM だけ Fake にする（.claude/rules/testing.md）。
  // 競合・失敗のテストでは、Tx の中のリポジトリを包んで実行順序を固定したり失敗させたりする（wrap）
  const send = (
    llm: LlmClient,
    input: SendMessageInput,
    wrap: {
      creditBalances?: (repository: CreditBalanceRepository) => CreditBalanceRepository
      creditGrants?: (repository: CreditGrantRepository) => CreditGrantRepository
    } = {},
  ) =>
    sendMessage(
      {
        conversations: createConversationRepository(db),
        messages: createMessageRepository(db),
        modelPrices: createModelPriceRepository(db),
        llm,
        tx: createTransactionManager(db, (t) => ({
          messages: createMessageRepository(t),
          creditBalances: (wrap.creditBalances ?? ((r) => r))(createCreditBalanceRepository(t)),
          creditGrants: (wrap.creditGrants ?? ((r) => r))(createCreditGrantRepository(t)),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      input,
    )

  const collect = async (events: AsyncIterable<SendMessageEvent>) => {
    const collected: SendMessageEvent[] = []
    for await (const event of events) collected.push(event)
    return collected
  }

  const createUserWithConversation = async () => {
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [conversation] = await db.insert(conversations).values({ userId: user.id }).returning()
    if (!conversation) throw new Error('準備: conversations の INSERT が行を返しませんでした')
    return { userId: user.id, conversationId: conversation.id }
  }

  beforeEach(async () => {
    await truncateAllTables(db)
    const [model] = await db.insert(models).values({ name: MODEL }).returning()
    if (!model) throw new Error('準備: models の INSERT が行を返しませんでした')
    await db.insert(modelPrices).values({
      modelId: model.id,
      inputPerMillionTokens: 3_000,
      outputPerMillionTokens: 15_000,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    })
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('その月の初回に送信したとき LLM を呼ぶ前に 今月分の無償付与と台帳の付与の記録が作られる', async () => {
    const alice = await createUserWithConversation()
    // LLM が呼ばれた時点の付与を記録してから、Fake に応答させる
    const grantsWhenLlmCalled: (typeof creditGrants.$inferSelect)[] = []
    const fake = new FakeLlmClient(() => ({ inputTokens: 5, outputTokens: 3 }))
    const llm: LlmClient = {
      async *stream(request) {
        grantsWhenLlmCalled.push(...(await db.select().from(creditGrants)))
        yield* fake.stream(request)
      },
    }

    await collect(send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }))

    expect(grantsWhenLlmCalled).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        source: 'monthly_free',
        amount: 100,
      }),
    ])
    const [grant] = grantsWhenLlmCalled
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'monthly_grant')),
    ).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        type: 'monthly_grant',
        amount: 100,
        creditGrantId: grant?.id,
      }),
    ])
  })

  it('応答が完了したとき 消費クレジットが 付与の残量・残高から引かれ 台帳に消費の記録が残る', async () => {
    const alice = await createUserWithConversation()
    // 1,000 × 3,000 / 1M + 1,000 × 15,000 / 1M = 3 + 15 = 18 クレジット（出力は max_tokens 以内に収める）
    const llm = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))

    await collect(send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }))

    const [grant] = await db.select().from(creditGrants)
    expect(grant).toMatchObject({ amount: 100, remaining: 82 })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 82 }),
    ])
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'consumption')),
    ).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        amount: -18,
        creditGrantId: grant?.id,
      }),
    ])
  })

  it('完了済みの送信を同じ client_message_id で再送したとき 二重に消費されない', async () => {
    const alice = await createUserWithConversation()
    // 18 クレジット消費する応答（1 回目の送信で 100 → 82）
    const llm = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))
    const input = { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }
    await collect(send(llm, input))

    const events = await collect(send(llm, input))

    // 保存済みの応答が返るだけで、消費はされない
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 82 }),
    ])
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'consumption')),
    ).toHaveLength(1)
  })

  it('バリアで 2 つの送信の消費を A→B の順に固定したとき B は残高行で A のコミットまで待たされ 残高・付与の残量は両方の消費を反映する', async () => {
    const alice = await createUserWithConversation()
    // 今月分の付与（100）と残高を用意しておく（送信前の月次付与では何も起きない）
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.userId,
        source: 'monthly_free',
        amount: 100,
        remaining: 100,
        ...monthlyGrantPeriod(new Date()),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 100 })
    const aRead = createBarrier()
    // A は 18 クレジット（1,000 × 3,000 / 1M + 1,000 × 15,000 / 1M）
    const llmA = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))
    // B は 15 クレジット（2,000 × 3,000 / 1M + 600 × 15,000 / 1M）。
    // A が消費の Tx で付与を読み終えるまで応答を返さない（B の消費の Tx が A より後に始まるように）
    const fakeB = new FakeLlmClient(() => ({ inputTokens: 2_000, outputTokens: 600 }))
    const llmB: LlmClient = {
      async *stream(request) {
        await aRead.wait()
        yield* fakeB.stream(request)
      },
    }

    // A: 消費の Tx で付与を読んだあと、B が残高行のロック待ちに入るのを確かめてから、引いてコミットする
    const sendA = collect(
      send(
        llmA,
        { ...alice, clientMessageId: crypto.randomUUID(), content: 'A' },
        {
          creditGrants: (repository) => ({
            ...repository,
            findActive: async (key) => {
              const grants = await repository.findActive(key)
              aRead.open()
              await waitUntilAnyWaitingForLock(db)
              return grants
            },
          }),
        },
      ),
    )
    // B: A のコミットを待ってから残高行を読むので、A の消費後の値から引く
    const sendB = collect(
      send(llmB, { ...alice, clientMessageId: crypto.randomUUID(), content: 'B' }),
    )
    await Promise.all([sendA, sendB])

    // 100 − 18 − 15 = 67（第 3 章の素朴版では、B が A の消費を知らずに 100 − 15 = 85 で上書きしていた）
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 67 }),
    ])
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 67 }),
    ])
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'consumption')),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amount: -18, creditGrantId: grant.id }),
        expect.objectContaining({ amount: -15, creditGrantId: grant.id }),
      ]),
    )
  })

  it('バリアで 消費の Tx（A）が残高行をロック中に 別の送信（B）の残高チェックが走ったとき チェックは A のコミットを待ち 消費後の残高 0 で拒否されて LLM は呼ばれない', async () => {
    const alice = await createUserWithConversation()
    // 今月分の付与の残りが 18。A の消費（18）で、ちょうど 0 になる
    await db.insert(creditGrants).values({
      userId: alice.userId,
      source: 'monthly_free',
      amount: 100,
      remaining: 18,
      ...monthlyGrantPeriod(new Date()),
    })
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 18 })
    const aRead = createBarrier()
    // A は 18 クレジット（1,000 × 3,000 / 1M + 1,000 × 15,000 / 1M）
    const llmA = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))
    let llmBCalled = false
    const fakeB = new FakeLlmClient(() => ({ inputTokens: 1, outputTokens: 1 }))
    const llmB: LlmClient = {
      stream(request) {
        llmBCalled = true
        return fakeB.stream(request)
      },
    }

    // A: 消費の Tx で付与を読んだあと、B が残高行のロック待ちに入るのを確かめてからコミットする
    const sendA = collect(
      send(
        llmA,
        { ...alice, clientMessageId: crypto.randomUUID(), content: 'A' },
        {
          creditGrants: (repository) => ({
            ...repository,
            findActive: async (key) => {
              const grants = await repository.findActive(key)
              aRead.open()
              await waitUntilAnyWaitingForLock(db)
              return grants
            },
          }),
        },
      ),
    )
    // B: A が消費の Tx に入ってから送信する。送信前チェックの残高は、残高行のロックを取ってから読む
    const sendB = (async () => {
      await aRead.wait()
      return collect(send(llmB, { ...alice, clientMessageId: crypto.randomUUID(), content: 'B' }))
    })()
    const [eventsA, eventsB] = await Promise.all([sendA, sendB])

    // ロックなしで読むと、B は A のコミット前の残高 18 を見て送信を通してしまう（TOCTOU）
    expect(eventsA.at(-1)).toMatchObject({ type: 'done' })
    expect(eventsB).toEqual([{ type: 'error', error: { type: 'insufficient_credits' } }])
    expect(llmBCalled).toBe(false)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 0 }),
    ])
  })

  it('残高が少なく出力単価が高いとき 「残高 ＋ 超過上限」で払える分の max_tokens が LLM に渡され 長い応答は打ち切られて残高は −上限 で止まる（切り捨てなし）', async () => {
    const alice = await createUserWithConversation()
    // 単価の改定で出力単価が上がった（1024 トークンの出力で 31 クレジット）
    const [model] = await db.select().from(models)
    if (!model) throw new Error('準備: models の行がありません')
    await db.insert(modelPrices).values({
      modelId: model.id,
      inputPerMillionTokens: 3_000,
      outputPerMillionTokens: 30_000,
      effectiveFrom: new Date('2026-06-01T00:00:00Z'),
    })
    // 今月分の付与の残りが 1
    await db.insert(creditGrants).values({
      userId: alice.userId,
      source: 'monthly_free',
      amount: 100,
      remaining: 1,
      ...monthlyGrantPeriod(new Date()),
    })
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 1 })
    // 2,000 トークン出力したい長い応答（max_tokens で打ち切られる）
    const requestedMaxTokens: number[] = []
    const fake = new FakeLlmClient(() => ({ inputTokens: 0, outputTokens: 2_000 }))
    const llm: LlmClient = {
      stream(request) {
        requestedMaxTokens.push(request.maxTokens)
        return fake.stream(request)
      },
    }

    await collect(send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }))

    // (1 + 20) × 1M / 30,000 = 700 トークン。700 × 30,000 / 1M = 21 クレジットで、残高は 1 − 21 = −20
    expect(requestedMaxTokens).toEqual([700])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: -20 }),
    ])
    expect(
      await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.type, 'write_off')),
    ).toEqual([])
  })

  it('出力単価が高く「残高 ＋ 超過上限」で 1 トークンも払えないとき（max_tokens が 0）LLM を呼ばずに残高不足のエラーを返し 送信は「失敗」になる', async () => {
    const alice = await createUserWithConversation()
    // 単価の改定で出力 1 トークンが 30 クレジットになった
    const [model] = await db.select().from(models)
    if (!model) throw new Error('準備: models の行がありません')
    await db.insert(modelPrices).values({
      modelId: model.id,
      inputPerMillionTokens: 3_000,
      outputPerMillionTokens: 30_000_000,
      effectiveFrom: new Date('2026-06-01T00:00:00Z'),
    })
    // 今月分の付与の残りが 1（(1 + 20) × 1M / 30,000,000 = 0.7 → max_tokens は 0）
    await db.insert(creditGrants).values({
      userId: alice.userId,
      source: 'monthly_free',
      amount: 100,
      remaining: 1,
      ...monthlyGrantPeriod(new Date()),
    })
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 1 })
    let llmCalled = false
    const fake = new FakeLlmClient(() => ({ inputTokens: 1, outputTokens: 1 }))
    const llm: LlmClient = {
      stream(request) {
        llmCalled = true
        return fake.stream(request)
      },
    }
    const clientMessageId = crypto.randomUUID()

    const events = await collect(send(llm, { ...alice, clientMessageId, content: 'hi' }))

    // max_tokens: 0 で LLM を呼ぶと、実際の API ではエラーになる
    expect(events).toEqual([{ type: 'error', error: { type: 'insufficient_credits' } }])
    expect(llmCalled).toBe(false)
    expect(
      await db.select().from(userMessages).where(eq(userMessages.clientMessageId, clientMessageId)),
    ).toEqual([expect.objectContaining({ status: 'failed' })])
  })

  it('残高が 0 のとき LLM を呼ばずに残高不足のエラーを返し 送信は「失敗」になる', async () => {
    const alice = await createUserWithConversation()
    // 今月分の付与を使い切った状態
    await db.insert(creditGrants).values({
      userId: alice.userId,
      source: 'monthly_free',
      amount: 100,
      remaining: 0,
      ...monthlyGrantPeriod(new Date()),
    })
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 0 })
    let llmCalled = false
    const fake = new FakeLlmClient(() => ({ inputTokens: 1, outputTokens: 1 }))
    const llm: LlmClient = {
      stream(request) {
        llmCalled = true
        return fake.stream(request)
      },
    }
    const clientMessageId = crypto.randomUUID()

    const events = await collect(send(llm, { ...alice, clientMessageId, content: 'hi' }))

    expect(events).toEqual([{ type: 'error', error: { type: 'insufficient_credits' } }])
    expect(llmCalled).toBe(false)
    expect(
      await db.select().from(userMessages).where(eq(userMessages.clientMessageId, clientMessageId)),
    ).toEqual([expect.objectContaining({ status: 'failed' })])
  })

  it('残高がマイナス（未精算あり）のとき LLM を呼ばずに残高不足のエラーを返す', async () => {
    const alice = await createUserWithConversation()
    // 今月分の付与を使い切り、さらに 8 を未精算にした状態（超過上限 20 の範囲内）
    await db.insert(creditGrants).values({
      userId: alice.userId,
      source: 'monthly_free',
      amount: 100,
      remaining: 0,
      ...monthlyGrantPeriod(new Date()),
    })
    await db.insert(creditBalances).values({ userId: alice.userId, balance: -8 })
    let llmCalled = false
    const fake = new FakeLlmClient(() => ({ inputTokens: 1, outputTokens: 1 }))
    const llm: LlmClient = {
      stream(request) {
        llmCalled = true
        return fake.stream(request)
      },
    }

    const events = await collect(
      send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }),
    )

    // 超過上限まで余裕があっても、未精算が残っている間は新しい送信を受け付けない
    expect(events).toEqual([{ type: 'error', error: { type: 'insufficient_credits' } }])
    expect(llmCalled).toBe(false)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: -8 }),
    ])
  })

  it('消費の途中で保存が失敗したとき 応答・利用記録・消費がまとめてロールバックされ 残高は変わらず 送信は「失敗」になる', async () => {
    const alice = await createUserWithConversation()
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.userId,
        source: 'monthly_free',
        amount: 100,
        remaining: 100,
        ...monthlyGrantPeriod(new Date()),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.userId, balance: 100 })
    const llm = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))
    const clientMessageId = crypto.randomUUID()
    const failure = new Error('残高の上書きに失敗した')

    // 完了の Tx の最後の書き込み（残高の上書き）で失敗させる。送信前の月次付与では残高を上書きしない
    const events = collect(
      send(
        llm,
        { ...alice, clientMessageId, content: 'hi' },
        {
          creditBalances: (repository) => ({
            ...repository,
            updateBalance: async () => {
              throw failure
            },
          }),
        },
      ),
    )

    await expect(events).rejects.toBe(failure)
    expect(await db.select().from(assistantMessages)).toEqual([])
    expect(await db.select().from(usageRecords)).toEqual([])
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 100 }),
    ])
    expect(await db.select().from(creditLedgerEntries)).toEqual([])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 100 }),
    ])
    expect(
      await db.select().from(userMessages).where(eq(userMessages.clientMessageId, clientMessageId)),
    ).toEqual([expect.objectContaining({ status: 'failed' })])
  })
})
