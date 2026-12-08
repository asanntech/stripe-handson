import { applyOverdraftLimit } from '@/domain/overdraft'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

// 付与の残量から引いたあとに、残高から credits を引く（消費・返金で共通。残高行をロックした Tx の中で呼ぶ）。
// 付与の残量で足りなかった分（shortfall）は未精算、残高が −超過上限 を下回る分は切り捨てとして台帳に記録する。
// balance は遅延失効を反映したあとの残高
export const deductFromBalance = async (
  {
    creditBalances,
    creditLedger,
  }: { creditBalances: CreditBalanceRepository; creditLedger: CreditLedgerRepository },
  {
    userId,
    balance,
    credits,
    shortfall,
  }: { userId: string; balance: number; credits: number; shortfall: number },
): Promise<void> => {
  // 付与の残量で足りなかった分は、未精算として全量を記録する（付与なし。次回の付与・購入で相殺する）
  if (shortfall > 0) {
    await creditLedger.record({
      userId,
      type: 'overdraft',
      amount: -shortfall,
      creditGrantId: null,
    })
  }
  // 残高は −超過上限 までしか引かない。超えた分は切り捨てとして戻す
  // （消費では同時送信の合算で超えたとき、返金では使用済みの購入が返金されたとき）。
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
