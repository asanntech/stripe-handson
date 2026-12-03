import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'

// 付与のときに相殺した未精算を、台帳に 2 行で記録する（月次付与・購入で共通）。
// 相殺（付与を指す・負）で付与の残量を減らし、未精算の解消（付与なし・正）で未精算を打ち消す。
// 付与を指す行の合計 = 付与の残量、全行の合計 = 残高を保つ（相殺は残高を動かさない）
export const recordSettlement = async (
  creditLedger: CreditLedgerRepository,
  { userId, creditGrantId, settled }: { userId: string; creditGrantId: string; settled: number },
): Promise<void> => {
  if (settled === 0) return
  await creditLedger.record({ userId, type: 'settlement', amount: -settled, creditGrantId })
  await creditLedger.record({
    userId,
    type: 'overdraft_settled',
    amount: settled,
    creditGrantId: null,
  })
}
