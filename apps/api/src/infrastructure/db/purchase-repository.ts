import { ok } from '@/domain/result'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'
import type { DbExecutor } from './client'
import { purchases } from './schema'

export const createPurchaseRepository = (db: DbExecutor): PurchaseRepository => ({
  create: async (purchase) => {
    const [row] = await db
      .insert(purchases)
      .values({ ...purchase, status: 'pending' })
      .returning({ id: purchases.id })
    if (!row) throw new Error('purchases の INSERT が行を返しませんでした')
    return ok(row)
  },
})
