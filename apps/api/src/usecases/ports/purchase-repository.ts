import type { Result } from '@/domain/result'

// 購入時点のパック・クレジット数・金額（パックの定義が変わっても、購入の内容は変えない）
export type NewPurchase = {
  userId: string
  idempotencyKey: string
  packId: string
  credits: number
  amountJpy: number
}

// 同じユーザー・同じ冪等キーの購入がすでにある（UNIQUE (user_id, idempotency_key)）
export type DuplicateIdempotencyKeyError = { type: 'duplicate_idempotency_key' }

// 業務上の意味がある制約違反（重複）だけを Result で返し、想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface PurchaseRepository {
  // 購入を「未決済」で作る
  create(purchase: NewPurchase): Promise<Result<{ id: string }, DuplicateIdempotencyKeyError>>
}
