import { describe, expect, it } from 'vitest'
import { FakePaymentGateway } from '@/infrastructure/payment/fake-payment-gateway'

describe('FakePaymentGateway', () => {
  const request = { purchaseId: 'p1', credits: 500, amountJpy: 500 }

  it('同じ冪等キーで 2 回作成を頼んだとき 同じセッションを返し、作成は 1 回だけ数える', async () => {
    const gateway = new FakePaymentGateway()

    const first = await gateway.createCheckoutSession({ ...request, idempotencyKey: 'key-1' })
    const second = await gateway.createCheckoutSession({ ...request, idempotencyKey: 'key-1' })
    // 冪等キーが違えば別のセッションになる
    const other = await gateway.createCheckoutSession({ ...request, idempotencyKey: 'key-2' })

    if (!first.ok || !second.ok || !other.ok) throw new Error('セッションを作れませんでした')
    expect(second.value).toEqual(first.value)
    expect(other.value.id).not.toBe(first.value.id)
    expect(gateway.createdCount).toBe(2)
  })

  it('「作成後にタイムアウト」を指定したとき Stripe 側にはセッションを作ったうえでエラーを返し、同じ冪等キーの再試行でそのセッションを返す', async () => {
    let attempt = 0
    // 1 回目だけ、作成後に応答が届かない（タイムアウト）
    const gateway = new FakePaymentGateway(() => ({ timeoutAfterCreate: ++attempt === 1 }))

    const timedOut = await gateway.createCheckoutSession({ ...request, idempotencyKey: 'key-1' })
    expect(timedOut).toEqual({
      ok: false,
      error: { type: 'checkout_unavailable', cause: expect.anything() },
    })
    expect(gateway.createdCount).toBe(1)

    const retried = await gateway.createCheckoutSession({ ...request, idempotencyKey: 'key-1' })
    expect(retried).toEqual({ ok: true, value: expect.objectContaining({ id: 'cs_test_1' }) })
    expect(gateway.createdCount).toBe(1)
  })
})
