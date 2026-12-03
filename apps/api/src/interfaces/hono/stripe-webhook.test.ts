import { createTestAppContext, TEST_STRIPE_WEBHOOK_SECRET } from '@test/helpers/app-context'
import { truncateAllTables } from '@test/helpers/database'
import Stripe from 'stripe'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  afterEach(() => {
    vi.restoreAllMocks()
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

  it('署名が不正・署名ヘッダーがないとき 400 を返してログに出さない', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rawBody = JSON.stringify({ id: 'evt_test_1', object: 'event', type: 'x', data: {} })

    expect((await postWebhook(rawBody, { 'stripe-signature': 't=1,v1=invalid' })).status).toBe(400)
    expect((await postWebhook(rawBody, {})).status).toBe(400)
    // 署名の不正はクライアント起因（4xx）なのでログに出さない（.claude/rules/error-logging.md）
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('受信箱への保存で想定外のエラーが起きたとき 500 を返し、原因をログに出す', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cause = new Error('DB の接続断')
    const app = createHonoApp({
      ...createTestAppContext({ db }),
      receiveStripeEvent: async () => {
        throw cause
      },
    })

    const response = await app.fetch(
      new Request('http://localhost/webhooks/stripe', { method: 'POST', body: '{}' }),
    )

    // 5xx なら Stripe が再送するので、保存できなかったイベントも失われない
    expect(response.status).toBe(500)
    expect(consoleError).toHaveBeenCalledWith('[webhooks.stripe]', cause)
  })
})
