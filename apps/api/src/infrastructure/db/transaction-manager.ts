import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import type { Db, DbTransaction } from './client'

// Drizzle はコールバックが throw したときだけロールバックする。
// Err を返したときも途中までの書き込みを戻すため、この番兵で throw してロールバックさせ、外側で Err に戻す
class RollbackForErr {
  constructor(readonly result: { ok: false; error: unknown }) {}
}

// どのリポジトリを Tx に紐づけるかは、呼び出し側（コンポジションルート）が createRepositories で決める。
// この関数はリポジトリの種類を知らない（リポジトリが増えても変わらない）
export const createTransactionManager = <R>(
  db: Db,
  createRepositories: (tx: DbTransaction) => R,
): TransactionManager<R> => ({
  run: async (fn) => {
    try {
      return await db.transaction(async (tx) => {
        const result = await fn(createRepositories(tx))
        if (!result.ok) throw new RollbackForErr(result)
        return result
      })
    } catch (error) {
      // 番兵は fn の Err をそのまま包んだものなので、型は fn の戻り値と同じ
      if (error instanceof RollbackForErr) return error.result as Awaited<ReturnType<typeof fn>>
      throw error
    }
  },
})
