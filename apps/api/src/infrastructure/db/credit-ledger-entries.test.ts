import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { getPgErrorCode } from '@/infrastructure/db/pg-error'
import { creditGrants, creditLedgerEntries, users } from '@/infrastructure/db/schema'

describe('credit_ledger_entries の制約', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  const createUserWithGrant = async () => {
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
    return { userId: alice.id, grantId: grant.id }
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('付与を指さない消費（consumption）を記録しようとしたとき CHECK 制約で拒否される', async () => {
    const { userId } = await createUserWithGrant()

    const error = await db
      .insert(creditLedgerEntries)
      .values({ userId, type: 'consumption', amount: -8, creditGrantId: null })
      .catch((e: unknown) => e)

    // 23514: check_violation（付与なしを許すのは未精算などの専用の type だけ）
    expect(getPgErrorCode(error)).toBe('23514')
  })

  it('付与を指す未精算（overdraft）を記録しようとしたとき CHECK 制約で拒否される', async () => {
    const { userId, grantId } = await createUserWithGrant()

    const error = await db
      .insert(creditLedgerEntries)
      .values({ userId, type: 'overdraft', amount: -8, creditGrantId: grantId })
      .catch((e: unknown) => e)

    // 23514: check_violation（未精算は付与の残量を減らさないので、付与を指さない）
    expect(getPgErrorCode(error)).toBe('23514')
  })

  it('付与を指す切り捨て（write_off）を記録しようとしたとき CHECK 制約で拒否される', async () => {
    const { userId, grantId } = await createUserWithGrant()

    const error = await db
      .insert(creditLedgerEntries)
      .values({ userId, type: 'write_off', amount: 11, creditGrantId: grantId })
      .catch((e: unknown) => e)

    // 23514: check_violation（切り捨ては付与の残量を動かさないので、付与を指さない）
    expect(getPgErrorCode(error)).toBe('23514')
  })
})
