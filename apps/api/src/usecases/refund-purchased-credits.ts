import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

export type PurchaseRefundRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 返金された購入のクレジットを、その購入分の付与の残量から取り消す（ダッシュボードでの全額返金。Webhook のワーカーの Tx の中で呼ぶ）
export const refundPurchasedCredits = async (
  { creditBalances, creditGrants, creditLedger }: PurchaseRefundRepositories,
  { userId, purchaseId, credits }: { userId: string; purchaseId: string; credits: number },
): Promise<void> => {
  // クレジットを更新する Tx は、最初に残高行をロックする（消費・付与と同時に走っても Lost Update にならない）
  const { balance } = await creditBalances.findOrCreateForUpdate(userId)
  const grant = await creditGrants.findByPurchaseId(purchaseId)
  // 支払済みの購入には付与が必ずある（付与と支払済みへの遷移は同じ Tx）ため、ここに来たらバグ
  if (grant === null) throw new Error(`購入 ${purchaseId} の付与が見つかりません`)
  await creditGrants.updateRemaining({
    grantId: grant.grantId,
    remaining: grant.remaining - credits,
  })
  await creditLedger.record({
    userId,
    type: 'refund',
    amount: -credits,
    creditGrantId: grant.grantId,
  })
  await creditBalances.updateBalance({ userId, balance: balance - credits })
}
