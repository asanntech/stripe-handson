import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

export type PurchaseGrantRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 支払済みになった購入のクレジットを付与する（有償・失効なし）。Webhook のワーカーの Tx の中で呼ぶ
export const grantPurchasedCredits = async (
  { creditBalances, creditGrants, creditLedger }: PurchaseGrantRepositories,
  { userId, purchaseId, credits }: { userId: string; purchaseId: string; credits: number },
): Promise<void> => {
  // クレジットを更新する Tx は、最初に残高行をロックする（消費・月次付与と同時に走っても Lost Update にならない）
  const { balance } = await creditBalances.findOrCreateForUpdate(userId)
  const grant = await creditGrants.createPurchase({
    userId,
    purchaseId,
    amount: credits,
    remaining: credits,
  })
  await creditLedger.record({ userId, type: 'purchase', amount: credits, creditGrantId: grant.id })
  await creditBalances.updateBalance({ userId, balance: balance + credits })
}
