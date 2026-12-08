import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createPurchaseRepository } from '@/infrastructure/db/purchase-repository'
import { purchases, users } from '@/infrastructure/db/schema'

describe('PurchaseRepository: 購入の作成', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('購入を未決済で作ったとき 購入時点のパック・クレジット数・金額とともに保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')

    const created = await createPurchaseRepository(db).create({
      userId: alice.id,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
      credits: 500,
      amountJpy: 500,
    })

    if (!created.ok) throw new Error('購入を作れませんでした')
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({
        id: created.value.id,
        userId: alice.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'pending',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
      }),
    ])
  })

  it('同じユーザー・同じ冪等キーで 2 回作ったとき 2 回目は重複エラーを返す（別ユーザーなら同じキーで作れる）', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [bob] = await db.insert(users).values({ name: 'bob' }).returning()
    if (!bob) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createPurchaseRepository(db)
    const idempotencyKey = '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11'
    const purchase = { idempotencyKey, packId: 'small', credits: 500, amountJpy: 500 }

    const first = await repository.create({ ...purchase, userId: alice.id })
    const second = await repository.create({ ...purchase, userId: alice.id })
    // キーの一意性はユーザーごと（再送のとき既存の購入を (user_id, idempotency_key) で引くのと範囲をそろえる）
    const otherUser = await repository.create({ ...purchase, userId: bob.id })

    expect(first.ok).toBe(true)
    expect(second).toEqual({ ok: false, error: { type: 'duplicate_idempotency_key' } })
    expect(otherUser.ok).toBe(true)
    expect(await db.select().from(purchases)).toHaveLength(2)
  })
})

describe('PurchaseRepository: 冪等キーでの取得', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('冪等キーで購入を引いたとき パックと保存済みの Checkout Session（未保存なら null）を返す', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createPurchaseRepository(db)
    const idempotencyKey = '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11'
    const created = await repository.create({
      userId: alice.id,
      idempotencyKey,
      packId: 'large',
      credits: 2000,
      amountJpy: 1800,
    })
    if (!created.ok) throw new Error('準備: 購入を作れませんでした')

    expect(await repository.findByIdempotencyKey({ userId: alice.id, idempotencyKey })).toEqual({
      id: created.value.id,
      packId: 'large',
      checkoutSession: null,
    })
    // 別の冪等キーの購入はない
    expect(
      await repository.findByIdempotencyKey({
        userId: alice.id,
        idempotencyKey: 'a3b0c9d2-5e61-4f7a-8b9c-0d1e2f3a4b5c',
      }),
    ).toBeNull()
  })
})

describe('PurchaseRepository: Checkout Session の保存', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('Checkout Session を保存したとき 冪等キーで引くとそのセッション ID・URL が返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createPurchaseRepository(db)
    const idempotencyKey = '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11'
    const created = await repository.create({
      userId: alice.id,
      idempotencyKey,
      packId: 'small',
      credits: 500,
      amountJpy: 500,
    })
    if (!created.ok) throw new Error('準備: 購入を作れませんでした')

    await repository.attachCheckoutSession({
      purchaseId: created.value.id,
      checkoutSession: { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' },
    })

    expect(await repository.findByIdempotencyKey({ userId: alice.id, idempotencyKey })).toEqual({
      id: created.value.id,
      packId: 'small',
      checkoutSession: { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' },
    })
  })
})

describe('PurchaseRepository: 支払済みへの遷移', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('未決済の購入を支払済みにしたとき 状態が paid になり 付与に使うユーザーとクレジット数を返す', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createPurchaseRepository(db)
    const created = await repository.create({
      userId: alice.id,
      idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
      packId: 'small',
      credits: 500,
      amountJpy: 500,
    })
    if (!created.ok) throw new Error('準備: 購入を作れませんでした')

    expect(
      await repository.markPaid({ purchaseId: created.value.id, paymentIntentId: 'pi_test_1' }),
    ).toEqual({ userId: alice.id, credits: 500 })

    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: created.value.id, status: 'paid' }),
    ])
  })
})
