import type { GrantRemaining } from '@/domain/allocation'

// 月次の無償付与（付与額をそのまま残量にする）
export type NewMonthlyGrant = {
  userId: string
  amount: number
  grantMonth: string
  expiresAt: Date
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditGrantRepository {
  // その月の分がすでにあれば作らずに null を返す
  createMonthly(grant: NewMonthlyGrant): Promise<{ id: string } | null>
  // その時点で使える付与（残量があり失効前）を消費順に返す（失効が早い順 → 失効なし、同じなら作成順）
  findActive(key: { userId: string; at: Date }): Promise<GrantRemaining[]>
  // 失効日時を過ぎたのに残量がある付与を返す（遅延失効の対象）
  findExpired(key: { userId: string; at: Date }): Promise<GrantRemaining[]>
  // 計算した残量で上書きする（第 3 章の素朴版: 同時に更新すると Lost Update が起きる）
  updateRemaining(grant: { grantId: string; remaining: number }): Promise<void>
}
