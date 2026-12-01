import { monthlyGrantPeriod } from '@/domain/monthly-grant'
import { calculateSettlement } from '@/domain/overdraft'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import { expireOverdueGrants } from './expire-overdue-grants'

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
  // 残高行をロックしてから読む（消費・ほかの残高参照と同時に走っても、読んだ値から上書きして Lost Update にならない）
  const { balance } = await creditBalances.findOrCreateForUpdate(userId)
  const expired = await expireOverdueGrants({ creditGrants, creditLedger }, { userId, at })
  let newBalance = balance - expired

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
    // 未精算があれば、新しい付与の残量から差し引く（相殺）。残高はすでにマイナスで引いてあるので動かさず、
    // 付与の残量を残高と一致させる（差し引かないと、ずれた分が翌月の失効で再び引かれる）
    const settled = calculateSettlement({ balance: newBalance, amount: MONTHLY_FREE_CREDITS })
    if (settled > 0) {
      await creditGrants.updateRemaining({
        grantId: grant.id,
        remaining: MONTHLY_FREE_CREDITS - settled,
      })
      await creditLedger.record({
        userId,
        type: 'settlement',
        amount: -settled,
        creditGrantId: grant.id,
      })
      await creditLedger.record({
        userId,
        type: 'overdraft_settled',
        amount: settled,
        creditGrantId: null,
      })
    }
    newBalance += MONTHLY_FREE_CREDITS
  }

  if (newBalance !== balance) await creditBalances.updateBalance({ userId, balance: newBalance })
  return { balance: newBalance }
}
