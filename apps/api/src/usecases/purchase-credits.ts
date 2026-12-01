import { CREDIT_PACKS, type CreditPackId } from '@/domain/credit-packs'
import { err, ok, type Result } from '@/domain/result'
import type { PaymentGateway, PaymentGatewayError } from '@/usecases/ports/payment-gateway'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'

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

// 購入を「未決済」で作る → purchase.id を冪等キーにして Checkout Session を作る（DB Tx の外）→ セッションを購入に保存する
export const purchaseCredits = async (
  deps: Deps,
  input: PurchaseCreditsInput,
): Promise<Result<{ purchaseId: string; checkoutUrl: string }, PurchaseCreditsError>> => {
  const pack = CREDIT_PACKS[input.packId]
  const created = await deps.purchases.create({ ...input, ...pack })
  if (!created.ok) {
    // 作成の失敗は重複（同じ冪等キーの購入がすでにある）だけ。種類を足したら、ここが typecheck で止まる
    created.error.type satisfies 'duplicate_idempotency_key'
    const existing = await deps.purchases.findByIdempotencyKey(input)
    if (existing === null) {
      // 衝突した直後に行が消えることはない（削除しない）ため、ここに来たらバグ
      throw new Error('冪等キーが衝突したのに既存の購入が見つかりません')
    }
    // 同じキーは同じ購入なので、内容が違えば再送ではない（最初の購入を返すと、頼んだものと違う決済ページに送ってしまう）
    if (existing.packId !== input.packId) return err({ type: 'idempotency_key_mismatch' })
    // セッションを保存済みなら、Stripe を呼ばずに同じ URL を返す
    if (existing.checkoutSession !== null) {
      return ok({ purchaseId: existing.id, checkoutUrl: existing.checkoutSession.url })
    }
    throw new Error('未対応: セッション未保存の購入への再送')
  }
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
