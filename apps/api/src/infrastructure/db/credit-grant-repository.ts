import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { DbExecutor } from './client'
import { creditGrants } from './schema'

export const createCreditGrantRepository = (db: DbExecutor): CreditGrantRepository => ({
  createMonthly: async ({ amount, ...grant }) => {
    const [row] = await db
      .insert(creditGrants)
      .values({ ...grant, source: 'monthly_free', amount, remaining: amount })
      .returning({ id: creditGrants.id })
    if (!row) throw new Error('credit_grants の INSERT が行を返しませんでした')
    return row
  },
})
