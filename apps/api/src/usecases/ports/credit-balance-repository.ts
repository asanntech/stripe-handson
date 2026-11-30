// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditBalanceRepository {
  // 残高行を取得する。まだなければ残高 0 で作る
  findOrCreate(userId: string): Promise<{ balance: number }>
  // 計算済みの残高をそのまま書き戻す（第 3 章の素朴版: 読んで計算して書き戻すので、同時に更新すると Lost Update が起きる）
  updateBalance(row: { userId: string; balance: number }): Promise<void>
}
