import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { creditBalances, users } from '@/infrastructure/db/schema'

describe('CreditBalanceRepository', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('残高行を初めて取得したとき 残高 0 の残高行が作られる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')

    const creditBalance = await createCreditBalanceRepository(db).findOrCreateForUpdate(alice.id)

    expect(creditBalance).toEqual({ balance: 0 })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 0 }),
    ])
  })

  it('計算した残高で上書きしたとき 次に取得すると その値が返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createCreditBalanceRepository(db)
    await repository.findOrCreateForUpdate(alice.id)

    await repository.updateBalance({ userId: alice.id, balance: 70 })

    expect(await repository.findOrCreateForUpdate(alice.id)).toEqual({ balance: 70 })
  })
})
