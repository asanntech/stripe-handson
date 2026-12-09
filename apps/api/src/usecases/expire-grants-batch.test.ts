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
import { expireGrantsBatch } from './expire-grants-batch'

// 失効バッチ。本人が送信・残高参照しない（休眠）ユーザーの分も、失効日時を過ぎた付与を失効させる
describe('失効バッチ（expireGrantsBatch）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  const tx = createTransactionManager(db, (t) => ({
    creditBalances: createCreditBalanceRepository(t),
    creditGrants: createCreditGrantRepository(t),
    creditLedger: createCreditLedgerRepository(t),
  }))

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('失効日時を過ぎて残量がある無償付与を持つユーザーにバッチを実行したとき 付与の残量を 0 にし、台帳に失効を記録し、残高を減らす', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 10 月の無償付与を 70 残したまま、11 月に入っても送信・残高参照していない
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 70,
        grantMonth: '2026-10-01',
        expiresAt: new Date('2026-10-31T15:00:00Z'),
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.id, balance: 70 })

    await expireGrantsBatch({ tx }, { at: new Date('2026-11-01T00:00:00Z') })

    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({ type: 'expiration', amount: -70, creditGrantId: grant.id }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 0 }),
    ])
  })
})
