import type { GrantRemaining } from '@/domain/allocation'

// 月次の無償付与。残量は付与額から未精算の相殺額を引いた値（相殺がなければ付与額と同じ）
export type NewMonthlyGrant = {
  userId: string
  amount: number
  remaining: number
  grantMonth: string
  expiresAt: Date
}

// 購入分の付与（有償・失効なし）。残量は付与額から未精算の相殺額を引いた値（相殺がなければ付与額と同じ）
export type NewPurchaseGrant = {
  userId: string
  purchaseId: string
  amount: number
  remaining: number
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditGrantRepository {
  // その月の分がすでにあれば作らずに null を返す
  createMonthly(grant: NewMonthlyGrant): Promise<{ id: string } | null>
  createPurchase(grant: NewPurchaseGrant): Promise<{ id: string }>
  // その時点で使える付与（残量があり失効前）を消費順に返す（失効が早い順 → 失効なし、同じなら作成順）
  findActive(key: { userId: string; at: Date }): Promise<GrantRemaining[]>
  // 失効日時を過ぎたのに残量がある付与を返す（遅延失効の対象）
  findExpired(key: { userId: string; at: Date }): Promise<GrantRemaining[]>
  // 失効日時を過ぎたのに残量がある付与を持つユーザーを、最大 limit 人返す（失効バッチの対象）
  findUserIdsWithExpired(key: { at: Date; limit: number }): Promise<string[]>
  // 購入分の付与を、元の購入で引く（返金のとき）。購入 1 件に付与は 1 つだけ（UNIQUE (purchase_id)）
  findByPurchaseId(purchaseId: string): Promise<GrantRemaining | null>
  // 計算した残量で上書きする（残高行をロックした Tx の中で呼ぶ。付与行は直接ロックしない）
  updateRemaining(grant: { grantId: string; remaining: number }): Promise<void>
}
