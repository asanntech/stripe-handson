import { CREDIT_PACKS, type CreditPackId } from '@/domain/credit-packs'
import { ok, type Result } from '@/domain/result'
import type { PaymentGateway, PaymentGatewayError } from '@/usecases/ports/payment-gateway'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'

export type PurchaseCreditsInput = {
  userId: string
  // 購入 API の Idempotency-Key ヘッダー
  idempotencyKey: string
  packId: CreditPackId
}

export type PurchaseCreditsError = PaymentGatewayError

type Deps = {
  purchases: PurchaseRepository
  paymentGateway: PaymentGateway
}

// 購入を「未決済」で作る → purchase.id を冪等キーにして Checkout Session を作る（DB Tx の外）→ セッションを購入に保存する
export const purchaseCredits = async (
  deps: Deps,
  input: PurchaseCreditsInput,
): Promise<Result<{ purchaseId: string; checkoutUrl: string }, PurchaseCreditsError>> => {
  const pack = CREDIT_PACKS[input.packId]
  const created = await deps.purchases.create({ ...input, ...pack })
  if (!created.ok) throw new Error('未対応: 同じ冪等キーの再送')
  const purchaseId = created.value.id

  const session = await deps.paymentGateway.createCheckoutSession({
    idempotencyKey: purchaseId,
    purchaseId,
    ...pack,
  })
  if (!session.ok) return session
  await deps.purchases.attachCheckoutSession({ purchaseId, checkoutSession: session.value })
  return ok({ purchaseId, checkoutUrl: session.value.url })
}
