// 台帳の記録。amount は残高の増減（どの記録も残高を動かす。台帳の合計 = credit_balances.balance）。
// type によって、付与の残量も動くか（付与を指す）、未精算だけが動くか（付与を指さない）が決まる。
// この対応は DB の CHECK（credit_ledger_entries_grant_only_when_required）と同じで、型でも強制する
export type NewCreditLedgerEntry = GrantLedgerEntry | UnsettledLedgerEntry

// 付与を指す記録: 付与の残量も動く（付与を指す記録の合計 = credit_grants.remaining）
// monthly_grant: 月次の無償付与（正）/ purchase: 購入（正）/ consumption: 消費（負）/ expiration: 失効（負）/
// settlement: 相殺。付与のときに未精算分を付与の残量から差し引く（負）/
// refund: 返金。返金された購入のクレジットを、その購入分の付与の残量から取り消す（負）
type GrantLedgerEntry = {
  userId: string
  type: 'monthly_grant' | 'purchase' | 'consumption' | 'expiration' | 'settlement' | 'refund'
  amount: number
  creditGrantId: string
}

// 付与を指さない記録: 未精算だけが動く（付与を指さない記録の合計 = −未精算額）
// overdraft: 未精算。付与の残量で足りなかった消費（負）/ write_off: 切り捨て。超過上限を超えた分を戻す（正）/
// overdraft_settled: 未精算の解消。相殺した分の未精算を打ち消す（正）
type UnsettledLedgerEntry = {
  userId: string
  type: 'overdraft' | 'write_off' | 'overdraft_settled'
  amount: number
  creditGrantId: null
}

// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditLedgerRepository {
  record(entry: NewCreditLedgerEntry): Promise<void>
}
