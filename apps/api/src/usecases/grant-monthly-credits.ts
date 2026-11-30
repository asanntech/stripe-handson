import { monthlyGrantPeriod } from '@/domain/monthly-grant'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

// 月次の無償付与の額（plan.md「月次付与と失効」）
const MONTHLY_FREE_CREDITS = 100

export type MonthlyGrantRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 失効した付与の残りを失効させてから、その月の分が未付与なら付与し、残高を返す
// （遅延失効・遅延付与。残高参照・送信の Tx の中で呼ぶ）
export const grantMonthlyCredits = async (
  { creditBalances, creditGrants, creditLedger }: MonthlyGrantRepositories,
  { userId, at }: { userId: string; at: Date },
): Promise<{ balance: number }> => {
  // 素朴版: 読んだ値から計算し、計算した値で上書きする（同時に更新すると Lost Update が起きる。第 4 章で直す）
  const { balance } = await creditBalances.findOrCreate(userId)
  let newBalance = balance

  // 前月までの無償付与の残りは繰り越さない（plan.md「月次付与と失効」）
  for (const { grantId, remaining } of await creditGrants.findExpired({ userId, at })) {
    await creditGrants.updateRemaining({ grantId, remaining: 0 })
    await creditLedger.record({
      userId,
      type: 'expiration',
      amount: -remaining,
      creditGrantId: grantId,
    })
    newBalance -= remaining
  }

  const grant = await creditGrants.createMonthly({
    userId,
    amount: MONTHLY_FREE_CREDITS,
    ...monthlyGrantPeriod(at),
  })
  // grant が null なら今月分は付与済み
  if (grant !== null) {
    await creditLedger.record({
      userId,
      type: 'monthly_grant',
      amount: MONTHLY_FREE_CREDITS,
      creditGrantId: grant.id,
    })
    newBalance += MONTHLY_FREE_CREDITS
  }

  if (newBalance !== balance) await creditBalances.updateBalance({ userId, balance: newBalance })
  return { balance: newBalance }
}
