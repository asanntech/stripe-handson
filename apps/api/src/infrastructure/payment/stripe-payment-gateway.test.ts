import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import { StripePaymentGateway } from '@/infrastructure/payment/stripe-payment-gateway'

// 実 API には接続せず、SDK の HTTP クライアントの fetch を差し替えて Stripe の応答を再現する。
// SDK がステータスをどのエラーのクラスにするかまで含めて、503（checkout_unavailable）か例外（500）かを固定する
describe('StripePaymentGateway', () => {
  const request = {
    idempotencyKey: 'purchase-1',
    purchaseId: 'purchase-1',
    credits: 500,
    amountJpy: 500,
  }

  const createGateway = (fetchFn: (url: string, init: RequestInit) => Promise<Response>) =>
    new StripePaymentGateway(
      // 再試行するとテストが遅くなり、再試行の後の結果を確かめたいわけでもないので 0 にする
      new Stripe('sk_test_dummy', {
        httpClient: Stripe.createFetchHttpClient(fetchFn as typeof fetch),
        maxNetworkRetries: 0,
      }),
      { successUrl: 'http://localhost/success', cancelUrl: 'http://localhost/cancel' },
    )

  const respondWith = (status: number, body: unknown) => async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  it('作成に成功したとき purchase.id を Idempotency-Key・client_reference_id にして セッションの ID と URL を返す', async () => {
    const sent: { idempotencyKey: string | null; body: URLSearchParams }[] = []
    const gateway = createGateway(async (_url, init) => {
      sent.push({
        idempotencyKey: new Headers(init.headers).get('idempotency-key'),
        body: new URLSearchParams(String(init.body)),
      })
      return respondWith(200, {
        id: 'cs_test_1',
        object: 'checkout.session',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      })()
    })

    const result = await gateway.createCheckoutSession(request)

    expect(result).toEqual({
      ok: true,
      value: { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' },
    })
    expect(sent).toHaveLength(1)
    const [{ idempotencyKey, body }] = sent as [(typeof sent)[number]]
    // Stripe 側の冪等キーと、Webhook で購入を引くための記録は、どちらも purchase.id
    expect(idempotencyKey).toBe('purchase-1')
    expect(body.get('client_reference_id')).toBe('purchase-1')
    expect(body.get('metadata[purchase_id]')).toBe('purchase-1')
    expect(body.get('line_items[0][price_data][unit_amount]')).toBe('500')
    expect(body.get('line_items[0][price_data][currency]')).toBe('jpy')
    // 支払い方法はカードだけ（非同期決済で、入金前に完了イベントが届かないようにする）
    expect(body.get('allowed_payment_method_types[0]')).toBe('card')
  })

  it.each([
    // 同じ Idempotency-Key のリクエストが Stripe 側でまだ処理中（SDK は StripeAPIError にする）
    { status: 409, type: 'idempotency_error' },
    { status: 429, type: 'rate_limit_error' },
    { status: 500, type: 'api_error' },
  ])(
    'Stripe が $status を返したとき 同じキーで再送すれば回復しうるので checkout_unavailable を返す',
    async ({ status, type }) => {
      const gateway = createGateway(respondWith(status, { error: { type, message: 'error' } }))

      expect(await gateway.createCheckoutSession(request)).toEqual({
        ok: false,
        error: { type: 'checkout_unavailable', cause: expect.any(Stripe.errors.StripeError) },
      })
    },
  )

  it('通信に失敗したとき（タイムアウトを含む）checkout_unavailable を返す', async () => {
    const gateway = createGateway(async () => {
      throw new TypeError('fetch failed')
    })

    expect(await gateway.createCheckoutSession(request)).toEqual({
      ok: false,
      error: {
        type: 'checkout_unavailable',
        cause: expect.any(Stripe.errors.StripeConnectionError),
      },
    })
  })

  it.each([
    { status: 400, type: 'invalid_request_error' },
    { status: 401, type: 'invalid_request_error' },
  ])(
    'Stripe が $status を返したとき 再送しても直らないバグ・設定ミスなので例外を投げる（500）',
    async ({ status, type }) => {
      const gateway = createGateway(respondWith(status, { error: { type, message: 'error' } }))

      await expect(gateway.createCheckoutSession(request)).rejects.toBeInstanceOf(
        Stripe.errors.StripeError,
      )
    },
  )
})
