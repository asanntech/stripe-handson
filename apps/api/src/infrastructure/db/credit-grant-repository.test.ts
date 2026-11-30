import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { creditGrants, users } from '@/infrastructure/db/schema'

describe('CreditGrantRepository: 月次付与の作成', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('月次付与を作成したとき 無償の付与として 付与額と同じ残量・付与月・失効日時で保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')

    const created = await createCreditGrantRepository(db).createMonthly({
      userId: alice.id,
      amount: 100,
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })

    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({
        id: created.id,
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 100,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      }),
    ])
  })
})
