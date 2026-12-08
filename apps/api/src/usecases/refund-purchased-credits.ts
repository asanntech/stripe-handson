import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import { deductFromBalance } from './deduct-from-balance'
import { expireOverdueGrants } from './expire-overdue-grants'

export type PurchaseRefundRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 返金された購入のクレジットを、その購入分の付与の残量から取り消す（ダッシュボードでの全額返金。Webhook のワーカーの Tx の中で呼ぶ）
export const refundPurchasedCredits = async (
  { creditBalances, creditGrants, creditLedger }: PurchaseRefundRepositories,
  {
    userId,
    purchaseId,
    credits,
    at,
  }: { userId: string; purchaseId: string; credits: number; at: Date },
): Promise<void> => {
  // クレジットを更新する Tx は、最初に残高行をロックする（消費・付与と同時に走っても Lost Update にならない）
  const locked = await creditBalances.findOrCreateForUpdate(userId)
  // 先に遅延失効させ、使えない付与を残高から除いてから超過上限を判定する（消費と同じ。consume-credits.ts）。
  // 失効前の残高のまま判定すると、あとの失効で −上限 を下回ってしまうため
  const expired = await expireOverdueGrants({ creditGrants, creditLedger }, { userId, at })
  const balance = locked.balance - expired
  const grant = await creditGrants.findByPurchaseId(purchaseId)
  // 支払済みの購入には付与が必ずある（付与と支払済みへの遷移は同じ Tx）ため、ここに来たらバグ
  if (grant === null) throw new Error(`購入 ${purchaseId} の付与が見つかりません`)
  // 付与の残量から取り消せるのは残っている分だけ（使用済みの購入が返金されたときは足りない）
  const reversed = Math.min(grant.remaining, credits)
  // 使い切った購入では取り消す分がないので、金額 0 の返金を記録しない（失効・未精算・切り捨てと同じ）
  if (reversed > 0) {
    await creditGrants.updateRemaining({
      grantId: grant.grantId,
      remaining: grant.remaining - reversed,
    })
    await creditLedger.record({
      userId,
      type: 'refund',
      amount: -reversed,
      creditGrantId: grant.grantId,
    })
  }
  // 足りない分は未精算、−超過上限 を超える分は切り捨てにして、残高を下げる
  await deductFromBalance(
    { creditBalances, creditLedger },
    { userId, balance, credits, shortfall: credits - reversed },
  )
}
