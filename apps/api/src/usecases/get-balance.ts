import { monthlyGrantPeriod } from '@/domain/monthly-grant'
import { ok } from '@/domain/result'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'

// 月次の無償付与の額（plan.md「月次付与と失効」）
const MONTHLY_FREE_CREDITS = 100

type Deps = {
  tx: TransactionManager<{
    creditBalances: CreditBalanceRepository
    creditGrants: CreditGrantRepository
    creditLedger: CreditLedgerRepository
  }>
}

// 残高を返す。その月の分が未付与なら、先に付与する（遅延付与）
export const getBalance = async (deps: Deps, input: { userId: string }) => {
  const { userId } = input
  const result = await deps.tx.run(async ({ creditBalances, creditGrants, creditLedger }) => {
    // 素朴版: 読んで計算して書き戻す（同時に更新すると Lost Update が起きる。第 4 章で直す）
    const { balance } = await creditBalances.findOrCreate(userId)
    const grant = await creditGrants.createMonthly({
      userId,
      amount: MONTHLY_FREE_CREDITS,
      ...monthlyGrantPeriod(new Date()),
    })
    await creditLedger.record({
      userId,
      type: 'monthly_grant',
      amount: MONTHLY_FREE_CREDITS,
      creditGrantId: grant.id,
    })
    const newBalance = balance + MONTHLY_FREE_CREDITS
    await creditBalances.updateBalance({ userId, balance: newBalance })
    return ok({ balance: newBalance })
  })
  // 想定内のエラーはない（error は never）ので、ここで値を取り出す
  if (!result.ok) return result.error
  return result.value
}
