import { allocateConsumption } from '@/domain/allocation'
import { applyOverdraftLimit } from '@/domain/overdraft'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import { expireOverdueGrants } from './expire-overdue-grants'

export type ConsumptionRepositories = {
  creditBalances: CreditBalanceRepository
  creditGrants: CreditGrantRepository
  creditLedger: CreditLedgerRepository
}

// 失効日時を過ぎた付与を失効させてから、消費したクレジットを有効な付与へ消費順に引き当てて引く。
// 足りない分は未精算、超過上限を超える分は切り捨て
// （応答の完了の Tx の中で呼ぶ）
export const consumeCredits = async (
  { creditBalances, creditGrants, creditLedger }: ConsumptionRepositories,
  { userId, credits, at }: { userId: string; credits: number; at: Date },
): Promise<void> => {
  // 残高行をロックしてから読む。同時の消費は A のコミットを待つので、読んだ値から計算して上書きしても Lost Update にならない
  const locked = await creditBalances.findOrCreateForUpdate(userId)
  // 先に遅延失効させ、使えない付与を残高から除いてから超過上限を判定する。
  // 月をまたいで完了した消費で、失効前の残高のまま判定すると、あとの失効で −上限 を下回ってしまうため
  const expired = await expireOverdueGrants({ creditGrants, creditLedger }, { userId, at })
  const balance = locked.balance - expired
  const grants = await creditGrants.findActive({ userId, at })
  const remainingOf = new Map(grants.map((grant) => [grant.grantId, grant.remaining]))
  const { allocations, shortfall } = allocateConsumption(grants, credits)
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
  }
  // 付与の残量で足りなかった分は、未精算として全量を記録する（付与なし。次回の付与・購入で相殺する）
  if (shortfall > 0) {
    await creditLedger.record({
      userId,
      type: 'overdraft',
      amount: -shortfall,
      creditGrantId: null,
    })
  }
  // 残高は −超過上限 までしか引かない。超えた分は切り捨てとして戻す（同時送信の合算で超えたとき）。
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
