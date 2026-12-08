import type { Result } from '@/domain/result'
import type { CheckoutSession } from './payment-gateway'

// 購入時点のパック・クレジット数・金額（パックの定義が変わっても、購入の内容は変えない）
export type NewPurchase = {
  userId: string
  idempotencyKey: string
  packId: string
  credits: number
  amountJpy: number
}

// 再送の判定に使う、保存済みの購入（Checkout Session は作成前やタイムアウトで未保存なら null）
export type StoredPurchase = {
  id: string
  packId: string
  checkoutSession: CheckoutSession | null
}

// 同じユーザー・同じ冪等キーの購入がすでにある（UNIQUE (user_id, idempotency_key)）
export type DuplicateIdempotencyKeyError = { type: 'duplicate_idempotency_key' }

// 業務上の意味がある制約違反（重複）だけを Result で返し、想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface PurchaseRepository {
  // 購入を「未決済」で作る
  create(purchase: NewPurchase): Promise<Result<{ id: string }, DuplicateIdempotencyKeyError>>
  findByIdempotencyKey(key: {
    userId: string
    idempotencyKey: string
  }): Promise<StoredPurchase | null>
  // 作成した Checkout Session を購入に保存する（再送では Stripe を呼ばずにこの URL を返す）
  attachCheckoutSession(input: {
    purchaseId: string
    checkoutSession: CheckoutSession
  }): Promise<void>
  // 未決済の購入を「支払済み」にして支払いの ID を保存し、付与に使う購入者とクレジット数（購入時点で固定したもの）を返す（Checkout の決済完了を Webhook で受けたとき）。
  // すでに支払済みなら何もせず null を返す（同じ購入の完了が別のイベントで届いたとき）
  markPaid(payment: {
    purchaseId: string
    paymentIntentId: string
  }): Promise<{ userId: string; credits: number } | null>
  // 支払済みの購入（支払いの ID で引く）を「返金済み」にし、取り消しに使う購入・購入者・クレジット数を返す（ダッシュボードでの全額返金を Webhook で受けたとき）。
  // すでに返金済みなら何もせず null を返す（同じ返金が別のイベントで届いたとき）
  markRefunded(
    paymentIntentId: string,
  ): Promise<{ purchaseId: string; userId: string; credits: number } | null>
}
