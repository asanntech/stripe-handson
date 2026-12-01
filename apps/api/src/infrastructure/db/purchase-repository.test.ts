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
})
