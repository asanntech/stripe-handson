import { ok } from '@/domain/result'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { type ExpirationRepositories, expireOverdueGrants } from './expire-overdue-grants'

type Deps = {
  tx: TransactionManager<{ creditBalances: CreditBalanceRepository } & ExpirationRepositories>
}

// 失効バッチ: 失効日時を過ぎたのに残量がある付与を、本人の送信・残高参照（遅延失効）を待たずに失効させる。
// ユーザーごとに 1 Tx で、消費・付与・返金と同じく残高行をロックの起点にする（ロック順序をそろえてデッドロックさせない）
export const expireGrantsBatch = async (deps: Deps, { at }: { at: Date }): Promise<void> => {
  const userIds = await deps.tx.run(async ({ creditGrants }) =>
    ok(await creditGrants.findUserIdsWithExpired({ at })),
  )
  // 想定内のエラーはない（error は never）ので、この分岐には来ない
  if (!userIds.ok) throw new Error('失効対象の取得は Err を返さないはず', { cause: userIds.error })
  for (const userId of userIds.value) {
    await deps.tx.run(async ({ creditBalances, creditGrants, creditLedger }) => {
      const { balance } = await creditBalances.findOrCreateForUpdate(userId)
      const expired = await expireOverdueGrants({ creditGrants, creditLedger }, { userId, at })
      await creditBalances.updateBalance({ userId, balance: balance - expired })
      return ok(undefined)
    })
  }
}
