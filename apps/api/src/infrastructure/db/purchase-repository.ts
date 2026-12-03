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
      .select({
        id: purchases.id,
        packId: purchases.packId,
        checkoutSessionId: purchases.checkoutSessionId,
        checkoutUrl: purchases.checkoutUrl,
      })
      .from(purchases)
      .where(and(eq(purchases.userId, userId), eq(purchases.idempotencyKey, idempotencyKey)))
    if (!row) return null
    const { id, packId, checkoutSessionId, checkoutUrl } = row
    const checkoutSession =
      checkoutSessionId !== null && checkoutUrl !== null
        ? { id: checkoutSessionId, url: checkoutUrl }
        : null
    return { id, packId, checkoutSession }
  },

  attachCheckoutSession: async ({ purchaseId, checkoutSession }) => {
    await db
      .update(purchases)
      .set({ checkoutSessionId: checkoutSession.id, checkoutUrl: checkoutSession.url })
      .where(eq(purchases.id, purchaseId))
  },

  markPaid: async (purchaseId) => {
    const [row] = await db
      .update(purchases)
      .set({ status: 'paid' })
      .where(eq(purchases.id, purchaseId))
      .returning({ userId: purchases.userId, credits: purchases.credits })
    if (!row) throw new Error(`購入 ${purchaseId} が見つかりません`)
    return row
  },
})
