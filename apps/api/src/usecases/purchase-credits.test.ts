import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { unwrap } from '@test/helpers/result'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createPurchaseRepository } from '@/infrastructure/db/purchase-repository'
import { purchases, users } from '@/infrastructure/db/schema'
import { FakePaymentGateway } from '@/infrastructure/payment/fake-payment-gateway'
import type { CheckoutSessionRequest, PaymentGateway } from '@/usecases/ports/payment-gateway'
import { type PurchaseCreditsInput, purchaseCredits } from './purchase-credits'

describe('クレジットの購入（purchaseCredits）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡し、Stripe だけ Fake にする（.claude/rules/testing.md）
  const purchase = (paymentGateway: PaymentGateway, input: PurchaseCreditsInput) =>
    purchaseCredits({ purchases: createPurchaseRepository(db), paymentGateway }, input)

  const createUser = async (name: string) => {
    const [user] = await db.insert(users).values({ name }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    return user.id
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('新しい冪等キーで購入したとき 未決済の購入を作り、purchase.id を冪等キーにして作った Checkout Session の URL を返し、セッションを購入に保存する', async () => {
    const userId = await createUser('alice')
    const requests: CheckoutSessionRequest[] = []
    const gateway = new FakePaymentGateway((request) => {
      requests.push(request)
      return {}
    })

    const result = unwrap(
      await purchase(gateway, {
        userId,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        packId: 'large',
      }),
    )

    expect(result).toEqual({
      purchaseId: expect.any(String),
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
    })
    // 購入時点のパックの内容を固定して保存し、作ったセッションを紐づける
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({
        id: result.purchaseId,
        userId,
        status: 'pending',
        packId: 'large',
        credits: 2000,
        amountJpy: 1800,
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      }),
    ])
    // Stripe 側の冪等キーは購入 ID（購入 API の冪等キーではない）
    expect(requests).toEqual([
      {
        idempotencyKey: result.purchaseId,
        purchaseId: result.purchaseId,
        credits: 2000,
        amountJpy: 1800,
      },
    ])
  })

  it('同じ冪等キーで再送したとき 購入を作り直さず、Stripe を呼ばずに保存済みの URL を返す', async () => {
    const userId = await createUser('alice')
    const gateway = new FakePaymentGateway()
    const input = {
      userId,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
    } as const
    const first = unwrap(await purchase(gateway, input))
    // 再送では Stripe を呼ばない（呼ばれたら失敗させて気づけるようにする）
    const unreachable: PaymentGateway = {
      createCheckoutSession: async () => {
        throw new Error('保存済みのセッションがあるのに Stripe を呼びました')
      },
    }

    const resent = unwrap(await purchase(unreachable, input))

    expect(resent).toEqual(first)
    expect(await db.select().from(purchases)).toHaveLength(1)
  })

  it('同じ冪等キーで別のパックを指定したとき 冪等キーの内容不一致を返し、Stripe を呼ばない', async () => {
    const userId = await createUser('alice')
    const gateway = new FakePaymentGateway()
    const idempotencyKey = '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11'
    unwrap(await purchase(gateway, { userId, idempotencyKey, packId: 'small' }))

    const mismatched = await purchase(gateway, { userId, idempotencyKey, packId: 'large' })

    expect(mismatched).toEqual({ ok: false, error: { type: 'idempotency_key_mismatch' } })
    // 最初の購入の内容は変えず、Stripe にも新しいセッションを作らない
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ packId: 'small', credits: 500, amountJpy: 500 }),
    ])
    expect(gateway.createdCount).toBe(1)
  })

  it('Checkout 作成がタイムアウトしたとき checkout_unavailable を返し、購入は未決済・セッション未保存のまま残る', async () => {
    const userId = await createUser('alice')
    // Stripe 側ではセッションを作ったが、応答が届かない
    const gateway = new FakePaymentGateway(() => ({ timeoutAfterCreate: true }))

    const result = await purchase(gateway, {
      userId,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
    })

    expect(result).toEqual({
      ok: false,
      error: { type: 'checkout_unavailable', cause: expect.anything() },
    })
    // 購入は消さずに残す（同じ冪等キーの再送で、同じ purchase.id を Stripe の冪等キーにして呼び直せるように）
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ status: 'pending', checkoutSessionId: null, checkoutUrl: null }),
    ])
  })

  it('Checkout 作成がタイムアウトしたあと同じ冪等キーで再送したとき 2 つ目のセッションを作らず、同じセッションの URL を返して保存する', async () => {
    const userId = await createUser('alice')
    let attempt = 0
    // 1 回目だけ、Stripe 側でセッションを作ったあとに応答が届かない
    const gateway = new FakePaymentGateway(() => ({ timeoutAfterCreate: ++attempt === 1 }))
    const input = {
      userId,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
    } as const
    const timedOut = await purchase(gateway, input)
    expect(timedOut.ok).toBe(false)

    const resent = unwrap(await purchase(gateway, input))

    // 同じ purchase.id を Stripe の冪等キーにして呼び直すので、1 回目に作られたセッションが返る
    expect(resent.checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_test_1')
    expect(gateway.createdCount).toBe(1)
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({
        id: resent.purchaseId,
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      }),
    ])
  })

  it('Checkout Session の作成中は 購入がコミット済みで他の接続から見える（Stripe 呼び出しを DB Tx の外で行う）', async () => {
    const userId = await createUser('alice')
    // Stripe の応答を待つ間に、別の接続から購入行が見えるかを確かめる
    const otherDb = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })
    const fake = new FakePaymentGateway()
    let visibleDuringCheckout: unknown[] = []
    const gateway: PaymentGateway = {
      createCheckoutSession: async (request) => {
        visibleDuringCheckout = await otherDb.select().from(purchases)
        return fake.createCheckoutSession(request)
      },
    }

    try {
      unwrap(
        await purchase(gateway, {
          userId,
          idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
          packId: 'small',
        }),
      )
    } finally {
      await otherDb.$client.end()
    }

    // Tx の中で Stripe を呼ぶと、応答を待つ間（タイムアウトなら数十秒）接続とロックを握ったままになる
    expect(visibleDuringCheckout).toEqual([
      expect.objectContaining({ status: 'pending', checkoutSessionId: null }),
    ])
  })

  it('バリアで同じ冪等キーの 2 リクエストを A が Stripe の応答待ち → B が最後まで → A の再開 の順に進めたとき 購入は 1 行・セッションは 1 つで、両方に同じ URL を返す', async () => {
    const userId = await createUser('alice')
    const aInCheckout = createBarrier()
    const bDone = createBarrier()
    const fake = new FakePaymentGateway()
    let calls = 0
    // A（1 回目の呼び出し）だけ、Stripe 側でセッションを作ったあと応答を返す前に止める
    const gateway: PaymentGateway = {
      createCheckoutSession: async (request) => {
        const result = await fake.createCheckoutSession(request)
        if (++calls === 1) {
          aInCheckout.open()
          await bDone.wait()
        }
        return result
      },
    }
    const input = {
      userId,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
    } as const

    const a = purchase(gateway, input)
    await aInCheckout.wait()
    // B は A の購入と衝突し、セッション未保存なので同じ purchase.id で Stripe を呼ぶ
    const b = unwrap(await purchase(gateway, input))
    bDone.open()
    const aResult = unwrap(await a)

    expect(aResult).toEqual(b)
    expect(fake.createdCount).toBe(1)
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({
        id: b.purchaseId,
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      }),
    ])
  })
})
