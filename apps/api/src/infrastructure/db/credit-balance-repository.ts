import { eq } from 'drizzle-orm'
import type { CreditBalanceRepository } from '@/usecases/ports/credit-balance-repository'
import type { DbExecutor } from './client'
import { creditBalances } from './schema'

export const createCreditBalanceRepository = (db: DbExecutor): CreditBalanceRepository => ({
  findOrCreateForUpdate: async (userId) => {
    // すでにあれば何もしない（同時に作ろうとしても主キーで 1 行に収まる）
    await db
      .insert(creditBalances)
      .values({ userId })
      .onConflictDoNothing({ target: creditBalances.userId })
    const [row] = await db
      .select({ balance: creditBalances.balance })
      .from(creditBalances)
      .where(eq(creditBalances.userId, userId))
      .for('update')
    if (!row) throw new Error('credit_balances の行が見つかりません（直前に作成済みのはず）')
    return row
  },

  updateBalance: async ({ userId, balance }) => {
    await db.update(creditBalances).set({ balance }).where(eq(creditBalances.userId, userId))
  },
})
