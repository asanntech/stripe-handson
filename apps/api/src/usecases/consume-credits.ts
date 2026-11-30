import { allocateConsumption } from '@/domain/allocation'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

export type ConsumptionRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 消費したクレジットを、有効な付与へ消費順に引き当てて引く（応答の完了の Tx の中で呼ぶ）
export const consumeCredits = async (
  { creditBalances, creditGrants, creditLedger }: ConsumptionRepositories,
  { userId, credits, at }: { userId: string; credits: number; at: Date },
): Promise<void> => {
  // 残高行をロックしてから読む。同時の消費は A のコミットを待つので、読んだ値から計算して上書きしても Lost Update にならない
  const { balance } = await creditBalances.findOrCreateForUpdate(userId)
  const grants = await creditGrants.findActive({ userId, at })
  const remainingOf = new Map(grants.map((grant) => [grant.grantId, grant.remaining]))
  // 付与の残量で足りなかった分（shortfall）の扱いは第 4 章（超過ポリシー）。ここでは引き当てた分だけ引く
  const { allocations } = allocateConsumption(grants, credits)
  let consumed = 0
  for (const { grantId, amount } of allocations) {
    await creditGrants.updateRemaining({
      grantId,
      remaining: (remainingOf.get(grantId) ?? 0) - amount,
    })
    await creditLedger.record({
      userId,
      type: 'consumption',
      amount: -amount,
      creditGrantId: grantId,
    })
    consumed += amount
  }
  await creditBalances.updateBalance({ userId, balance: balance - consumed })
}
