import { truncateAllTables } from '@test/helpers/database'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { getPgErrorCode } from '@/infrastructure/db/pg-error'
import { creditBalances, users } from '@/infrastructure/db/schema'

describe('credit_balances の制約', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  const createBalance = async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.id, balance: 0 })
    return alice.id
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('残高を −上限（−20）ちょうどに更新したとき 更新できる', async () => {
    const userId = await createBalance()

    await db.update(creditBalances).set({ balance: -20 }).where(eq(creditBalances.userId, userId))

    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId, balance: -20 }),
    ])
  })

  it('残高を −上限 未満に更新したとき CHECK 制約で拒否される（アプリの計算を誤ったときの最後の砦）', async () => {
    const userId = await createBalance()

    const error = await db
      .update(creditBalances)
      .set({ balance: -21 })
      .where(eq(creditBalances.userId, userId))
      .catch((e: unknown) => e)

    // 23514: check_violation
    expect(getPgErrorCode(error)).toBe('23514')
  })
})
