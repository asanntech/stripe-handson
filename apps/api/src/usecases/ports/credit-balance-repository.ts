// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditBalanceRepository {
  // 残高行を取得する。まだなければ残高 0 で作る
  findOrCreate(userId: string): Promise<{ balance: number }>
  // 計算した残高で上書きする（第 3 章の素朴版: 読んだ値から計算した値で上書きするので、同時に更新すると Lost Update が起きる）
  updateBalance(row: { userId: string; balance: number }): Promise<void>
}
