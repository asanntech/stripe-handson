import { calculateSettlement } from '@/domain/overdraft'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import { recordSettlement } from './record-settlement'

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
  // 未精算があれば、購入の付与の残量から差し引く（相殺）。残高はすでにマイナスで引いてあるので、
  // 付与の残量だけを減らして残高と一致させる（月次付与の相殺と同じ。grant-monthly-credits.ts）
  const settled = calculateSettlement({ balance, amount: credits })
  const grant = await creditGrants.createPurchase({
    userId,
    purchaseId,
    amount: credits,
    remaining: credits - settled,
  })
  await creditLedger.record({ userId, type: 'purchase', amount: credits, creditGrantId: grant.id })
  await recordSettlement(creditLedger, { userId, creditGrantId: grant.id, settled })
  await creditBalances.updateBalance({ userId, balance: balance + credits })
}
