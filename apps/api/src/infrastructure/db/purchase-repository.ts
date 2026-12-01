import { and, eq } from 'drizzle-orm'
import { err, ok } from '@/domain/result'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'
import type { DbExecutor } from './client'
import { purchases } from './schema'

export const createPurchaseRepository = (db: DbExecutor): PurchaseRepository => ({
  create: async (purchase) => {
    const [row] = await db
      .insert(purchases)
      .values({ ...purchase, status: 'pending' })
      // 衝突したら何もせず 0 行を返す（例外にしないので Tx を壊さない）
      .onConflictDoNothing({ target: [purchases.userId, purchases.idempotencyKey] })
      .returning({ id: purchases.id })
    return row ? ok(row) : err({ type: 'duplicate_idempotency_key' })
  },

  findByIdempotencyKey: async ({ userId, idempotencyKey }) => {
    const [row] = await db
      .select({ id: purchases.id, packId: purchases.packId })
      .from(purchases)
      .where(and(eq(purchases.userId, userId), eq(purchases.idempotencyKey, idempotencyKey)))
    return row ? { ...row, checkoutSession: null } : null
  },
})
