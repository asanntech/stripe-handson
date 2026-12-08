import { applyOverdraftLimit } from '@/domain/overdraft'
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
  // 付与の残量から取り消せるのは残っている分だけ（使用済みの購入が返金されたときは足りない）
  const reversed = Math.min(grant.remaining, credits)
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
  // 足りない分は未精算として全量を記録し、残高をマイナスにする（付与なし。次回の付与・購入で相殺する）
  const shortfall = credits - reversed
  if (shortfall > 0) {
    await creditLedger.record({
      userId,
      type: 'overdraft',
      amount: -shortfall,
      creditGrantId: null,
    })
  }
  // 残高は −超過上限 までしか下げない。超えた分は切り捨てとして戻す（消費と同じ。consume-credits.ts）。
  // 台帳の合計（−credits + writtenOff = −charged）が残高の変化と一致する
  const { charged, writtenOff } = applyOverdraftLimit({ balance, credits })
  if (writtenOff > 0) {
    await creditLedger.record({
      userId,
      type: 'write_off',
      amount: writtenOff,
      creditGrantId: null,
    })
  }
  await creditBalances.updateBalance({ userId, balance: balance - charged })
}
