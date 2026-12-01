// 想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface CreditBalanceRepository {
  // 残高行を FOR UPDATE でロックして取得する。まだなければ残高 0 で作る。
  // ユーザーのクレジット（残高・付与の残量）を更新する Tx は、最初にこれを呼んでロックの起点にする
  findOrCreateForUpdate(userId: string): Promise<{ balance: number }>
  // 計算した残高で上書きする（findOrCreateForUpdate でロックした Tx の中で呼ぶ。ロックなしだと Lost Update が起きる）
  updateBalance(row: { userId: string; balance: number }): Promise<void>
}
