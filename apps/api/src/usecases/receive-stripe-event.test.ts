import { truncateAllTables } from '@test/helpers/database'
import { unwrap } from '@test/helpers/result'
import Stripe from 'stripe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { stripeEvents } from '@/infrastructure/db/schema'
import { createStripeEventInboxRepository } from '@/infrastructure/db/stripe-event-inbox-repository'
import { StripeWebhookVerifier } from '@/infrastructure/payment/stripe-webhook'
import { receiveStripeEvent } from './receive-stripe-event'

describe('Stripe Webhook の受信（receiveStripeEvent）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })
  const secret = 'whsec_test_secret'
  const stripe = new Stripe('sk_test_dummy')

  // 署名の検証は通信しないので実物を使う（Fake にするのは通信する外部 API だけ）
  const receive = (request: { rawBody: string; signature: string | null }) =>
    receiveStripeEvent(
      {
        stripeWebhook: new StripeWebhookVerifier(stripe, { secret }),
        stripeEvents: createStripeEventInboxRepository(db),
      },
      request,
    )

  const signedRequest = (event: { id: string; type: string }) => {
    const rawBody = JSON.stringify({ object: 'event', data: { object: {} }, ...event })
    return {
      rawBody,
      signature: stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret }),
    }
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('正しい署名のイベントを受け取ったとき 受信箱に「未処理」で保存する', async () => {
    const request = signedRequest({ id: 'evt_test_1', type: 'checkout.session.completed' })

    unwrap(await receive(request))

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({
        eventId: 'evt_test_1',
        type: 'checkout.session.completed',
        payload: JSON.parse(request.rawBody),
        status: 'pending',
      }),
    ])
  })

  it('同じ event_id のイベントを 2 回受け取ったとき 受信箱は 1 行のままで、どちらも成功を返す', async () => {
    // Stripe は 200 を受け取れなかったイベントを同じ event_id で再送する
    const request = signedRequest({ id: 'evt_test_1', type: 'checkout.session.completed' })

    expect(await receive(request)).toEqual({ ok: true, value: undefined })
    expect(await receive(request)).toEqual({ ok: true, value: undefined })

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_1' }),
    ])
  })

  it('署名が不正・署名ヘッダーがないとき 受信箱に保存せず invalid_signature を返す', async () => {
    const request = signedRequest({ id: 'evt_test_1', type: 'checkout.session.completed' })
    // 署名したあとに本体を書き換えた（改ざん）
    const tampered = { ...request, rawBody: request.rawBody.replace('evt_test_1', 'evt_test_2') }

    expect(await receive(tampered)).toEqual({ ok: false, error: { type: 'invalid_signature' } })
    expect(await receive({ ...request, signature: null })).toEqual({
      ok: false,
      error: { type: 'invalid_signature' },
    })
    expect(await db.select().from(stripeEvents)).toEqual([])
  })
})
