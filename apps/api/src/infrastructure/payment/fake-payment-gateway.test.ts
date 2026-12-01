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
})
