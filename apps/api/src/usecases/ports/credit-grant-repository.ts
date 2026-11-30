// 月次の無償付与（付与額をそのまま残量にする）
export type NewMonthlyGrant = {
  userId: string
  amount: number
  grantMonth: string
  expiresAt: Date
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditGrantRepository {
  createMonthly(grant: NewMonthlyGrant): Promise<{ id: string }>
}
