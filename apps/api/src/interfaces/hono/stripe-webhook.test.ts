import { createTestAppContext, TEST_STRIPE_WEBHOOK_SECRET } from '@test/helpers/app-context'
import { truncateAllTables } from '@test/helpers/database'
import Stripe from 'stripe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { stripeEvents } from '@/infrastructure/db/schema'
import { createHonoApp } from './app'

// API 経由で確かめるのは、raw body と署名ヘッダーの受け渡し・ユースケースの結果 → ステータスの変換・5xx のログだけ。
// 受信の流れ（重複・署名の検証）は usecases/receive-stripe-event.test.ts で検証する（.claude/rules/testing.md）
describe('Stripe Webhook のルート', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })
  const stripe = new Stripe('sk_test_dummy')

  const postWebhook = (rawBody: string, headers: Record<string, string>) =>
    createHonoApp(createTestAppContext({ db })).fetch(
      new Request('http://localhost/webhooks/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: rawBody,
      }),
    )

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('Webhook のルートに正しい署名で送ったとき 200 を返す', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_test_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: { object: {} },
    })
    const signature = stripe.webhooks.generateTestHeaderString({
      payload: rawBody,
      secret: TEST_STRIPE_WEBHOOK_SECRET,
    })

    const response = await postWebhook(rawBody, { 'stripe-signature': signature })

    expect(response.status).toBe(200)
    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_1' }),
    ])
  })
})
