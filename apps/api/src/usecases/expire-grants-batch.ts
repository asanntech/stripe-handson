import { ok } from '@/domain/result'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { type ExpirationRepositories, expireOverdueGrants } from './expire-overdue-grants'

// 一度に取得する失効対象のユーザー数（全員分を一度にメモリへ載せない）
const DEFAULT_BATCH_SIZE = 100

type Deps = {
  tx: TransactionManager<{ creditBalances: CreditBalanceRepository } & ExpirationRepositories>
}

// 失効バッチ: 失効日時を過ぎたのに残量がある付与を、本人の送信・残高参照（遅延失効）を待たずに失効させ、
// 失効させたユーザー数を返す。
// ユーザーごとに 1 Tx で、消費・付与・返金と同じく残高行をロックの起点にする（ロック順序をそろえてデッドロックさせない）
export const expireGrantsBatch = async (
  deps: Deps,
  { at, batchSize = DEFAULT_BATCH_SIZE }: { at: Date; batchSize?: number },
): Promise<{ expiredUsers: number }> => {
  let expiredUsers = 0
  while (true) {
    const userIds = await deps.tx.run(async ({ creditGrants }) =>
      ok(await creditGrants.findUserIdsWithExpired({ at, limit: batchSize })),
    )
    // 想定内のエラーはない（error は never）ので、この分岐には来ない
    if (!userIds.ok)
      throw new Error('失効対象の取得は Err を返さないはず', { cause: userIds.error })
    // 失効させたユーザーは次の取得の対象から外れるので、空になるまで先頭から取り直せばよい
    if (userIds.value.length === 0) return { expiredUsers }
    for (const userId of userIds.value) {
      // 取得から残高行のロックまでの間に、消費などの遅延失効で失効済みになっていれば 0 なので数えない
      if ((await expireForUser(deps, { userId, at })) > 0) expiredUsers++
    }
  }
}

// 1 ユーザー分の Tx: 残高行をロックしてから失効対象を読み直して失効させ、失効させた量を返す
const expireForUser = async (deps: Deps, { userId, at }: { userId: string; at: Date }) => {
  const result = await deps.tx.run(async ({ creditBalances, creditGrants, creditLedger }) => {
    const { balance } = await creditBalances.findOrCreateForUpdate(userId)
    const expired = await expireOverdueGrants({ creditGrants, creditLedger }, { userId, at })
    await creditBalances.updateBalance({ userId, balance: balance - expired })
    return ok(expired)
  })
  // 想定内のエラーはない（error は never）ので、この分岐には来ない
  if (!result.ok) throw new Error('失効は Err を返さないはず', { cause: result.error })
  return result.value
}
