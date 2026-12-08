import { unwrap } from '@test/helpers/result'
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import { StripeWebhookVerifier } from './stripe-webhook'

// 署名の検証は Stripe SDK のローカルな計算（通信しない）なので、実物をそのまま使う。
// 署名は Stripe が Webhook に付けるのと同じ形式で、テスト用のシークレットから作る（plan.md「テスト方針」）
describe('Stripe Webhook の署名検証（StripeWebhookVerifier）', () => {
  const secret = 'whsec_test_secret'
  const stripe = new Stripe('sk_test_dummy')
  const verifier = new StripeWebhookVerifier(stripe, { secret })

  it('正しい署名のペイロードを検証したとき イベントの ID・種類・本体を返す', () => {
    const event = {
      id: 'evt_test_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_1', client_reference_id: 'purchase-1' } },
    }
    const rawBody = JSON.stringify(event)
    const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret })

    expect(unwrap(verifier.verify({ rawBody, signature }))).toEqual({
      eventId: 'evt_test_1',
      type: 'checkout.session.completed',
      payload: event,
    })
  })

  it('checkout.session.completed を読み替えたとき セッションに記録した購入 ID と支払いの ID を返し、それ以外の種類は対象外にする', () => {
    const payload = {
      id: 'evt_test_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          client_reference_id: 'purchase-1',
          payment_status: 'paid',
          payment_intent: 'pi_test_1',
        },
      },
    }

    expect(verifier.toPaymentEvent({ type: 'checkout.session.completed', payload })).toEqual({
      type: 'checkout_completed',
      purchaseId: 'purchase-1',
      // 返金（charge.refunded）は支払いの ID しか持たないので、購入を引けるよう取り出しておく
      paymentIntentId: 'pi_test_1',
    })
    expect(
      verifier.toPaymentEvent({ type: 'customer.created', payload: { type: 'customer.created' } }),
    ).toEqual({ type: 'ignored' })
  })

  it('全額返金の charge.refunded を読み替えたとき 返金された支払いの ID を返す', () => {
    // ダッシュボードで返金すると、返金された Charge を本体に持つイベントが届く（Charge は支払いの ID だけを持つ）
    const payload = {
      id: 'evt_test_2',
      object: 'event',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          object: 'charge',
          payment_intent: 'pi_test_1',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    }

    expect(verifier.toPaymentEvent({ type: 'charge.refunded', payload })).toEqual({
      type: 'charge_refunded',
      paymentIntentId: 'pi_test_1',
    })
  })

  it('部分返金の charge.refunded を読み替えたとき 例外にする（全額返金だけの運用から外れた操作に、隔離で気づけるようにする）', () => {
    // ダッシュボードで金額を指定して一部だけ返金すると、refunded: false のまま charge.refunded が届く
    const payload = {
      id: 'evt_test_2',
      object: 'event',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          object: 'charge',
          payment_intent: 'pi_test_1',
          amount: 500,
          amount_refunded: 200,
          refunded: false,
        },
      },
    }

    expect(() => verifier.toPaymentEvent({ type: 'charge.refunded', payload })).toThrow('ch_test_1')
  })

  it('支払いの ID がない charge.refunded を読み替えたとき 例外にする（購入を引けないため）', () => {
    const payload = {
      id: 'evt_test_2',
      object: 'event',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          object: 'charge',
          payment_intent: null,
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    }

    expect(() => verifier.toPaymentEvent({ type: 'charge.refunded', payload })).toThrow('ch_test_1')
  })

  it('支払いの ID がない checkout.session.completed を読み替えたとき 例外にする（返金のときに購入を引けなくなるため）', () => {
    const payload = {
      id: 'evt_test_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          client_reference_id: 'purchase-1',
          payment_status: 'paid',
          payment_intent: null,
        },
      },
    }

    expect(() => verifier.toPaymentEvent({ type: 'checkout.session.completed', payload })).toThrow(
      'cs_test_1',
    )
  })

  it('支払いが済んでいない checkout.session.completed を読み替えたとき 例外にする（付与させない）', () => {
    // コンビニ払いなどの非同期決済は、入金前に payment_status: 'unpaid' で完了イベントが届く
    const payload = {
      id: 'evt_test_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: { id: 'cs_test_1', client_reference_id: 'purchase-1', payment_status: 'unpaid' },
      },
    }

    expect(() => verifier.toPaymentEvent({ type: 'checkout.session.completed', payload })).toThrow(
      'cs_test_1',
    )
  })
})
