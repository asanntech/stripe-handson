import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

export type ExpirationRepositories = {
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 失効日時を過ぎたのに残量がある付与を失効させ（遅延失効）、失効させた量の合計を返す。
// 残高は呼び出し側が更新する。残高行をロックした Tx の中で呼ぶ
export const expireOverdueGrants = async (
  { creditGrants, creditLedger }: ExpirationRepositories,
  { userId, at }: { userId: string; at: Date },
): Promise<number> => {
  let expired = 0
  // 前月までの無償付与の残りは繰り越さない（plan.md「月次付与と失効」）
  for (const { grantId, remaining } of await creditGrants.findExpired({ userId, at })) {
    await creditGrants.updateRemaining({ grantId, remaining: 0 })
    await creditLedger.record({
      userId,
      type: 'expiration',
      amount: -remaining,
      creditGrantId: grantId,
    })
    expired += remaining
  }
  return expired
}
