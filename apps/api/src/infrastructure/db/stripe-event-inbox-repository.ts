import { asc, eq } from 'drizzle-orm'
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

  findNextPendingForUpdate: async () => {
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
      .for('update')
    return row ?? null
  },

  markProcessed: async (id) => {
    await db
      .update(stripeEvents)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(stripeEvents.id, id))
  },
})
