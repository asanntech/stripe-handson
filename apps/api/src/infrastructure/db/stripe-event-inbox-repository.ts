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
})
