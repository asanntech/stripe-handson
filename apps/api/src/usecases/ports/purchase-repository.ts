import type { Result } from '@/domain/result'

// 購入時点のパック・クレジット数・金額（パックの定義が変わっても、購入の内容は変えない）
export type NewPurchase = {
  userId: string
  idempotencyKey: string
  packId: string
  credits: number
  amountJpy: number
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface PurchaseRepository {
  // 購入を「未決済」で作る
  create(purchase: NewPurchase): Promise<Result<{ id: string }, never>>
}
