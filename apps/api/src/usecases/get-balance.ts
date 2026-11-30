import { ok } from '@/domain/result'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { grantMonthlyCredits, type MonthlyGrantRepositories } from './grant-monthly-credits'

type Deps = {
  tx: TransactionManager<MonthlyGrantRepositories>
}

// 残高を返す。その月の分が未付与なら、先に付与する（遅延付与）
export const getBalance = async (deps: Deps, input: { userId: string }) => {
  const result = await deps.tx.run(async (repos) =>
    ok(await grantMonthlyCredits(repos, { userId: input.userId, at: new Date() })),
  )
  // 想定内のエラーはない（error は never）ので、この分岐には来ない
  if (!result.ok) throw new Error('残高の参照は Err を返さないはず', { cause: result.error })
  return result.value
}
