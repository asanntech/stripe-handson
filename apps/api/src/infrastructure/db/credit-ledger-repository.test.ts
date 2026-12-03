import { truncateAllTables } from '@test/helpers/database'
import { createPaidPurchase } from '@test/helpers/purchase'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { creditGrants, creditLedgerEntries, users } from '@/infrastructure/db/schema'

describe('CreditLedgerRepository', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('台帳に記録したとき 種類・増減額・付与への参照が保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 100,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')

    await createCreditLedgerRepository(db).record({
      userId: alice.id,
      type: 'monthly_grant',
      amount: 100,
      creditGrantId: grant.id,
    })

    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: alice.id,
        type: 'monthly_grant',
        amount: 100,
        creditGrantId: grant.id,
      }),
    ])
  })

  it('台帳に消費を記録したとき 種類「消費」・負の増減額で保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 67,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')

    await createCreditLedgerRepository(db).record({
      userId: alice.id,
      type: 'consumption',
      amount: -33,
      creditGrantId: grant.id,
    })

    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: alice.id,
        type: 'consumption',
        amount: -33,
        creditGrantId: grant.id,
      }),
    ])
  })

  it('台帳に失効を記録したとき 種類「失効」・負の増減額で保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 30,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')

    await createCreditLedgerRepository(db).record({
      userId: alice.id,
      type: 'expiration',
      amount: -30,
      creditGrantId: grant.id,
    })

    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: alice.id,
        type: 'expiration',
        amount: -30,
        creditGrantId: grant.id,
      }),
    ])
  })

  it('台帳に購入を記録したとき 種類「購入」・正の増減額で 購入分の付与を指して保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'purchase',
        purchaseId: await createPaidPurchase(db, alice.id),
        amount: 500,
        remaining: 500,
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')

    await createCreditLedgerRepository(db).record({
      userId: alice.id,
      type: 'purchase',
      amount: 500,
      creditGrantId: grant.id,
    })

    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: alice.id,
        type: 'purchase',
        amount: 500,
        creditGrantId: grant.id,
      }),
    ])
  })
})
