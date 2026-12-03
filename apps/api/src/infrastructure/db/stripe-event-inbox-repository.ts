import { and, asc, eq, sql } from 'drizzle-orm'
import type { StripeEventInbox } from '@/usecases/ports/stripe-event-inbox'
import type { DbExecutor } from './client'
import { stripeEvents } from './schema'

export const createStripeEventInboxRepository = (db: DbExecutor): StripeEventInbox => ({
  save: async (event) => {
    await db
      .insert(stripeEvents)
      .values({ ...event, status: 'pending' })
      // 再送されたイベントは保存済みなので何もしない（受信は成功として 200 を返す）
      .onConflictDoNothing({ target: stripeEvents.eventId })
  },

  findNextPendingForUpdateSkipLocked: async () => {
    const [row] = await db
      .select({
        id: stripeEvents.id,
        eventId: stripeEvents.eventId,
        type: stripeEvents.type,
        payload: stripeEvents.payload,
      })
      .from(stripeEvents)
      .where(eq(stripeEvents.status, 'pending'))
      .orderBy(asc(stripeEvents.createdAt), asc(stripeEvents.id))
      .limit(1)
      // ほかのワーカーが処理中（ロック中）の行は待たずに飛ばし、次の未処理を取る
      .for('update', { skipLocked: true })
    return row ?? null
  },

  markProcessed: async (id) => {
    await db
      .update(stripeEvents)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(stripeEvents.id, id))
  },

  recordFailure: async ({ id, error }) => {
    const [row] = await db
      .update(stripeEvents)
      // 読んだ値に足して書き戻さず、DB 上で加算する（同じイベントの失敗が同時に記録されても数え漏らさない）
      .set({ attempts: sql`${stripeEvents.attempts} + 1`, lastError: error })
      // 未処理のときだけ。ロールバックから記録までの間に、ほかのワーカーが処理し終えていることがある
      .where(and(eq(stripeEvents.id, id), eq(stripeEvents.status, 'pending')))
      .returning({ attempts: stripeEvents.attempts })
    return row ?? null
  },

  quarantine: async (id) => {
    await db
      .update(stripeEvents)
      .set({ status: 'quarantined' })
      // 未処理のときだけ（処理済みのイベントを隔離で上書きすると、手動の再処理で二重に処理される）
      .where(and(eq(stripeEvents.id, id), eq(stripeEvents.status, 'pending')))
  },
})
