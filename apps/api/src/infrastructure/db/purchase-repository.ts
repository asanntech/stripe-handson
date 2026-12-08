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

  markPaid: async ({ purchaseId, paymentIntentId }) => {
    // 未決済のときだけ更新する（条件付き UPDATE）。同じ購入の完了が 2 回届いても、更新できるのは 1 回だけ
    const [row] = await db
      .update(purchases)
      .set({ status: 'paid', paymentIntentId })
      .where(and(eq(purchases.id, purchaseId), eq(purchases.status, 'pending')))
      .returning({ userId: purchases.userId, credits: purchases.credits })
    if (row) return row
    // 更新できなかったのは、支払済みだったか、購入がないか（行がないのは想定外なので例外にする）
    const [existing] = await db
      .select({ id: purchases.id })
      .from(purchases)
      .where(eq(purchases.id, purchaseId))
    if (!existing) throw new Error(`購入 ${purchaseId} が見つかりません`)
    return null
  },

  markRefunded: async (paymentIntentId) => {
    // 支払済みのときだけ更新する（条件付き UPDATE）。同じ返金が 2 回届いても、更新できるのは 1 回だけ
    const [row] = await db
      .update(purchases)
      .set({ status: 'refunded' })
      .where(and(eq(purchases.paymentIntentId, paymentIntentId), eq(purchases.status, 'paid')))
      .returning({ purchaseId: purchases.id, userId: purchases.userId, credits: purchases.credits })
    if (row) return row
    // 更新できなかったのは、返金済みだったか、購入がないか（Checkout の完了より先に届いたなど。例外にしてリトライに回す）
    const [existing] = await db
      .select({ id: purchases.id })
      .from(purchases)
      .where(eq(purchases.paymentIntentId, paymentIntentId))
    if (!existing) throw new Error(`支払い ${paymentIntentId} の購入が見つかりません`)
    return null
  },
})
