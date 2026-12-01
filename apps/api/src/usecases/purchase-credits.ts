import { CREDIT_PACKS, type CreditPackId } from '@/domain/credit-packs'
import { err, ok, type Result } from '@/domain/result'
import type { PaymentGateway, PaymentGatewayError } from '@/usecases/ports/payment-gateway'
import type { PurchaseRepository, StoredPurchase } from '@/usecases/ports/purchase-repository'

export type PurchaseCreditsInput = {
  userId: string
  // 購入 API の Idempotency-Key ヘッダー
  idempotencyKey: string
  packId: CreditPackId
}

// idempotency_key_mismatch: 同じ冪等キーで、最初の購入と違う内容（パック）が指定された（キーの使い回しなどのクライアントのバグ）
export type PurchaseCreditsError = PaymentGatewayError | { type: 'idempotency_key_mismatch' }

type Deps = {
  purchases: PurchaseRepository
  paymentGateway: PaymentGateway
}

// 購入を「未決済」で作る → purchase.id を冪等キーにして Checkout Session を作る（DB Tx の外）→ セッションを購入に保存する。
// 同じ冪等キーの再送では購入を作り直さず、セッションを保存済みならその URL を返し、未保存なら同じ purchase.id で作り直す
export const purchaseCredits = async (
  deps: Deps,
  input: PurchaseCreditsInput,
): Promise<Result<{ purchaseId: string; checkoutUrl: string }, PurchaseCreditsError>> => {
  const pack = CREDIT_PACKS[input.packId]
  const accepted = await acceptPurchase(deps, input)
  if (!accepted.ok) return accepted
  const { id: purchaseId, checkoutSession } = accepted.value
  // セッションを保存済みなら、Stripe を呼ばずに同じ URL を返す
  if (checkoutSession !== null) return ok({ purchaseId, checkoutUrl: checkoutSession.url })

  // 新しい購入か、前回のセッション作成の結果を受け取れなかった（タイムアウトなど）購入。
  // Stripe 側では作成済みかもしれないが、同じ purchase.id を冪等キーにするので 2 つ目は作られない
  const session = await deps.paymentGateway.createCheckoutSession({
    idempotencyKey: purchaseId,
    purchaseId,
    ...pack,
  })
  if (!session.ok) return session
  await deps.purchases.attachCheckoutSession({ purchaseId, checkoutSession: session.value })
  return ok({ purchaseId, checkoutUrl: session.value.url })
}

// 購入を「未決済」で作る。同じ冪等キーの購入がすでにあれば、作らずにそれを返す
const acceptPurchase = async (
  deps: Deps,
  input: PurchaseCreditsInput,
): Promise<Result<StoredPurchase, { type: 'idempotency_key_mismatch' }>> => {
  const created = await deps.purchases.create({ ...input, ...CREDIT_PACKS[input.packId] })
  if (created.ok) return ok({ id: created.value.id, packId: input.packId, checkoutSession: null })
  // 作成の失敗は重複（同じ冪等キーの購入がすでにある）だけ。種類を足したら、ここが typecheck で止まる
  created.error.type satisfies 'duplicate_idempotency_key'

  const existing = await deps.purchases.findByIdempotencyKey(input)
  if (existing === null) {
    // 衝突した直後に行が消えることはない（削除しない）ため、ここに来たらバグ
    throw new Error('冪等キーが衝突したのに既存の購入が見つかりません')
  }
  // 同じキーは同じ購入なので、内容が違えば再送ではない（最初の購入を返すと、頼んだものと違う決済ページに送ってしまう）
  if (existing.packId !== input.packId) return err({ type: 'idempotency_key_mismatch' })
  return ok(existing)
}
