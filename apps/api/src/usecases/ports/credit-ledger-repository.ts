// 台帳の記録。amount は残高の増減（付与は正、消費・失効は負）
export type NewCreditLedgerEntry = {
  userId: string
  type: 'monthly_grant' | 'consumption' | 'expiration'
  amount: number
  creditGrantId: string
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditLedgerRepository {
  record(entry: NewCreditLedgerEntry): Promise<void>
}
