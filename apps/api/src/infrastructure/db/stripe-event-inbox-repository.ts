import { asc, eq, sql } from 'drizzle-orm'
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
      .where(eq(stripeEvents.id, id))
      .returning({ attempts: stripeEvents.attempts })
    if (!row) throw new Error(`受信箱のイベント ${id} が見つかりません`)
    return row
  },

  quarantine: async (id) => {
    await db.update(stripeEvents).set({ status: 'quarantined' }).where(eq(stripeEvents.id, id))
  },
})
