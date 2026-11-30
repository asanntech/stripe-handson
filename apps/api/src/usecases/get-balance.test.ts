import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import {
  creditBalances,
  creditGrants,
  creditLedgerEntries,
  users,
} from '@/infrastructure/db/schema'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { getBalance } from './get-balance'

describe('残高の参照（getBalance）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  const balanceOf = (userId: string) =>
    getBalance(
      {
        tx: createTransactionManager(db, (t) => ({
          creditBalances: createCreditBalanceRepository(t),
          creditGrants: createCreditGrantRepository(t),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      { userId },
    )

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('その月の初回に残高を参照したとき 100 クレジットが付与され 残高 100 が返り 台帳に付与の記録が残る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')

    const result = await balanceOf(alice.id)

    expect(result).toEqual({ balance: 100 })
    const [grant] = await db.select().from(creditGrants)
    expect(grant).toMatchObject({ userId: alice.id, source: 'monthly_free', remaining: 100 })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 100 }),
    ])
    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: alice.id,
        type: 'monthly_grant',
        amount: 100,
        creditGrantId: grant?.id,
      }),
    ])
  })

  it('同じ月に 2 回目の残高参照をしたとき 再付与されず その時点の残高が返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    await balanceOf(alice.id)
    // 1 回目のあとに 18 消費した状態にする（再付与されれば 182 になる）
    await db.update(creditBalances).set({ balance: 82 })
    await db.update(creditGrants).set({ remaining: 82 })

    const result = await balanceOf(alice.id)

    expect(result).toEqual({ balance: 82 })
    expect(await db.select().from(creditGrants)).toHaveLength(1)
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(1)
  })
})
