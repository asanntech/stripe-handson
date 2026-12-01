import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { AppClient } from '@stripe-handson/contract'
import { truncateAllTables } from '@test/helpers/database'
import { createTestRpcContext } from '@test/helpers/rpc-context'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { purchases, users } from '@/infrastructure/db/schema'
import { FakePaymentGateway } from '@/infrastructure/payment/fake-payment-gateway'
import { createHonoApp } from '@/interfaces/hono/app'
import type { PaymentGateway } from '@/usecases/ports/payment-gateway'

// API 経由で確かめるのは、Idempotency-Key ヘッダーの受け渡し・入力の検証・ユースケースのエラー → contract のエラーの変換だけ。
// 業務の流れ（再送・タイムアウト・競合）は usecases/purchase-credits.test.ts で検証する（.claude/rules/testing.md）
describe('購入 API', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  const createUser = async (name = 'alice') => {
    const [user] = await db.insert(users).values({ name }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    return user.id
  }

  const createClient = (
    headers: Record<string, string>,
    paymentGateway?: PaymentGateway,
  ): AppClient => {
    const app = createHonoApp(
      createTestRpcContext(paymentGateway === undefined ? { db } : { db, paymentGateway }),
    )
    return createORPCClient(
      new RPCLink({
        url: 'http://localhost/api',
        headers,
        fetch: async (request) => app.fetch(request),
      }),
    )
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('Idempotency-Key ヘッダー付きで購入 API を呼んだとき purchaseId と checkoutUrl を返す', async () => {
    const userId = await createUser()
    const client = createClient({
      'x-user-id': userId,
      'idempotency-key': '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
    })

    const first = await client.purchases.create({ packId: 'small' })
    // 同じヘッダーで再送すると、同じ購入が返る（ヘッダーの値が冪等キーとしてユースケースに渡っている）
    const resent = await client.purchases.create({ packId: 'small' })

    expect(first).toEqual({
      purchaseId: expect.any(String),
      checkoutUrl: expect.stringMatching(/^https:\/\//),
    })
    expect(resent).toEqual(first)
  })

  it('Idempotency-Key ヘッダーがない・UUID でないとき 400 を返し 購入を作らない', async () => {
    const userId = await createUser()
    const withoutKey = createClient({ 'x-user-id': userId })
    const invalidKey = createClient({ 'x-user-id': userId, 'idempotency-key': 'not-a-uuid' })

    await expect(withoutKey.purchases.create({ packId: 'small' })).rejects.toMatchObject({
      code: 'INVALID_IDEMPOTENCY_KEY',
      status: 400,
    })
    await expect(invalidKey.purchases.create({ packId: 'small' })).rejects.toMatchObject({
      code: 'INVALID_IDEMPOTENCY_KEY',
      status: 400,
    })
    expect(await db.select().from(purchases)).toEqual([])
  })

  it('同じ冪等キーで別のパックを指定したとき 422 を返し サーバー側のログには出さない', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const userId = await createUser()
    const client = createClient({
      'x-user-id': userId,
      'idempotency-key': '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
    })
    await client.purchases.create({ packId: 'small' })

    await expect(client.purchases.create({ packId: 'large' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_MISMATCH',
      status: 422,
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('Checkout Session の作成に失敗したとき 503 を返し procedure 名付きで原因をサーバー側のログに出す', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const userId = await createUser()
    const client = createClient(
      { 'x-user-id': userId, 'idempotency-key': '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11' },
      new FakePaymentGateway(() => ({ timeoutAfterCreate: true })),
    )

    await expect(client.purchases.create({ packId: 'small' })).rejects.toMatchObject({
      code: 'CHECKOUT_UNAVAILABLE',
      status: 503,
    })
    expect(consoleError).toHaveBeenCalledWith(
      '[purchases.create]',
      expect.objectContaining({
        status: 503,
        cause: expect.objectContaining({ type: 'checkout_unavailable' }),
      }),
    )
  })
})
