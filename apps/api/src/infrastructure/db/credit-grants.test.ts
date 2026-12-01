import { truncateAllTables } from '@test/helpers/database'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { getPgErrorCode } from '@/infrastructure/db/pg-error'
import { creditGrants, users } from '@/infrastructure/db/schema'

describe('credit_grants の制約', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 付与額 100・残量 50 の無償付与を作る
  const createGrant = async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 50,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    return grant.id
  }

  const updateRemaining = (grantId: string, remaining: number) =>
    db
      .update(creditGrants)
      .set({ remaining })
      .where(eq(creditGrants.id, grantId))
      .then(() => null)
      .catch((e: unknown) => e)

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('付与の残量を 0 未満 または 付与額より大きく更新したとき CHECK 制約で拒否され 0 と付与額ちょうどは更新できる', async () => {
    const grantId = await createGrant()

    // 23514: check_violation（残量は付与を超えて増えず、0 未満にもならない。足りない分は未精算として残高で扱う）
    expect(getPgErrorCode(await updateRemaining(grantId, -1))).toBe('23514')
    expect(getPgErrorCode(await updateRemaining(grantId, 101))).toBe('23514')
    expect(await updateRemaining(grantId, 0)).toBeNull()
    expect(await updateRemaining(grantId, 100)).toBeNull()
  })
})
