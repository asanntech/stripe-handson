import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilAnyWaitingForLock } from '@test/helpers/lock'
import { createPaidPurchase } from '@test/helpers/purchase'
import { asc } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { ok } from '@/domain/result'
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
import { consumeCredits } from './consume-credits'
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

  it('失効日時前の付与・購入分（失効なし）・残量 0 の付与だけのユーザーがいるとき バッチはそのユーザーの付与・台帳・残高を変えない', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    await db.insert(creditGrants).values([
      // 10 月の無償付与は使い切って失効日時を過ぎた（失効させる残りがない）
      {
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 0,
        grantMonth: '2026-10-01',
        expiresAt: new Date('2026-10-31T15:00:00Z'),
      },
      // 11 月の無償付与はまだ失効日時前
      {
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 40,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      },
      // 購入分は失効しない
      {
        userId: alice.id,
        source: 'purchase',
        purchaseId: await createPaidPurchase(db, alice.id),
        amount: 500,
        remaining: 500,
        grantMonth: null,
        expiresAt: null,
      },
    ])
    await db.insert(creditBalances).values({ userId: alice.id, balance: 540 })
    const grantsBefore = await db.select().from(creditGrants).orderBy(asc(creditGrants.id))
    const balancesBefore = await db.select().from(creditBalances)

    await expireGrantsBatch({ tx }, { at: new Date('2026-11-15T00:00:00Z') })

    expect(await db.select().from(creditGrants).orderBy(asc(creditGrants.id))).toEqual(grantsBefore)
    expect(await db.select().from(creditLedgerEntries)).toEqual([])
    expect(await db.select().from(creditBalances)).toEqual(balancesBefore)
  })

  it('失効対象のユーザーが分割の件数を超えるとき 分割の件数ずつ取得して 1 回の実行で全員を失効させ、処理したユーザー数を返す（失効対象のないユーザーは数えない）', async () => {
    const dormant = await db
      .insert(users)
      .values([{ name: 'alice' }, { name: 'bob' }, { name: 'carol' }])
      .returning()
    const [dave] = await db.insert(users).values({ name: 'dave' }).returning()
    if (dormant.length !== 3 || !dave) {
      throw new Error('準備: users の INSERT が行を返しませんでした')
    }
    // alice・bob・carol は 10 月の無償付与を残したまま 11 月に入った
    await db.insert(creditGrants).values(
      dormant.map((user) => ({
        userId: user.id,
        source: 'monthly_free' as const,
        amount: 100,
        remaining: 30,
        grantMonth: '2026-10-01',
        expiresAt: new Date('2026-10-31T15:00:00Z'),
      })),
    )
    await db
      .insert(creditBalances)
      .values(dormant.map((user) => ({ userId: user.id, balance: 30 })))
    // dave は 10 月分を使い切っている（失効させる残りがない）
    await db.insert(creditGrants).values({
      userId: dave.id,
      source: 'monthly_free',
      amount: 100,
      remaining: 0,
      grantMonth: '2026-10-01',
      expiresAt: new Date('2026-10-31T15:00:00Z'),
    })
    await db.insert(creditBalances).values({ userId: dave.id, balance: 0 })

    const result = await expireGrantsBatch(
      { tx },
      { at: new Date('2026-11-01T00:00:00Z'), batchSize: 2 },
    )

    expect(result).toEqual({ expiredUsers: 3 })
    expect(await db.select().from(creditGrants)).toEqual(
      Array.from({ length: 4 }, () => expect.objectContaining({ remaining: 0 })),
    )
    expect(await db.select().from(creditBalances)).toEqual(
      Array.from({ length: 4 }, () => expect.objectContaining({ balance: 0 })),
    )
  })

  it('失効日時ちょうど（expires_at = 実行時刻）の付与があるとき 失効させる（消費で使える範囲 expires_at > 実行時刻 と隙間なく接する）', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 10 月の無償付与の失効日時（JST 11/1 0:00）ちょうどにバッチが動いた
    const expiresAt = new Date('2026-10-31T15:00:00Z')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 70,
        grantMonth: '2026-10-01',
        expiresAt,
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.id, balance: 70 })

    const result = await expireGrantsBatch({ tx }, { at: expiresAt })

    expect(result).toEqual({ expiredUsers: 1 })
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 0 }),
    ])
  })

  it('バリアで消費の Tx（A）が残高行をロック中にバッチ（B）を実行したとき B は A のコミットを待ち、A の遅延失効で失効済みの付与を二重に失効させない', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 10 月の無償付与を 70 残したまま 11 月に入り、購入分 500 もある
    const [expired, purchase] = await db
      .insert(creditGrants)
      .values([
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 70,
          grantMonth: '2026-10-01',
          expiresAt: new Date('2026-10-31T15:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 500,
          remaining: 500,
          grantMonth: null,
          expiresAt: null,
        },
      ])
      .returning()
    if (!expired || !purchase) {
      throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    }
    await db.insert(creditBalances).values({ userId: alice.id, balance: 570 })
    const at = new Date('2026-11-01T00:00:00Z')
    const aRead = createBarrier()

    // A: 10 クレジットの消費（応答の完了）。遅延失効のあと付与を読んだところで、B が残高行のロック待ちに入るのを確かめてからコミットする
    const consumptionA = createTransactionManager(db, (t) => {
      const creditGrantsA = createCreditGrantRepository(t)
      return {
        creditBalances: createCreditBalanceRepository(t),
        creditGrants: {
          ...creditGrantsA,
          findActive: async (key: { userId: string; at: Date }) => {
            const grants = await creditGrantsA.findActive(key)
            aRead.open()
            await waitUntilAnyWaitingForLock(db)
            return grants
          },
        },
        creditLedger: createCreditLedgerRepository(t),
      }
    }).run(async (repos) => ok(await consumeCredits(repos, { userId: alice.id, credits: 10, at })))
    // B: A の遅延失効のあとに始める。A はまだコミットしていないので、失効対象の取得では alice が返る。
    // 残高行で A のコミットを待ってから失効対象を読み直す
    const batchB = (async () => {
      await aRead.wait()
      return expireGrantsBatch({ tx }, { at })
    })()
    const [, resultB] = await Promise.all([consumptionA, batchB])

    // 失効は A の 1 回だけ（−70）。B が取得したときの残量 70 で失効させると、残量と残高から二重に引かれる
    expect(resultB).toEqual({ expiredUsers: 0 })
    expect(await db.select().from(creditGrants).orderBy(asc(creditGrants.amount))).toEqual([
      expect.objectContaining({ id: expired.id, remaining: 0 }),
      expect.objectContaining({ id: purchase.id, remaining: 490 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 490 }),
    ])
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'expiration', amount: -70 },
        { type: 'consumption', amount: -10 },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(2)
  })

  it('バリアでバッチ（A）が残高行をロック中に消費（B）を実行したとき B は A のコミットを待ち、失効後の残高で消費する', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 10 月の無償付与を 70 残したまま 11 月に入り、購入分 500 もある
    const [expired, purchase] = await db
      .insert(creditGrants)
      .values([
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 70,
          grantMonth: '2026-10-01',
          expiresAt: new Date('2026-10-31T15:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 500,
          remaining: 500,
          grantMonth: null,
          expiresAt: null,
        },
      ])
      .returning()
    if (!expired || !purchase) {
      throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    }
    await db.insert(creditBalances).values({ userId: alice.id, balance: 570 })
    const at = new Date('2026-11-01T00:00:00Z')
    const aRead = createBarrier()

    // A: バッチ。残高行をロックして失効対象を読んだところで、B が残高行のロック待ちに入るのを確かめてからコミットする
    const batchA = expireGrantsBatch(
      {
        tx: createTransactionManager(db, (t) => {
          const creditGrantsA = createCreditGrantRepository(t)
          return {
            creditBalances: createCreditBalanceRepository(t),
            creditGrants: {
              ...creditGrantsA,
              findExpired: async (key: { userId: string; at: Date }) => {
                const grants = await creditGrantsA.findExpired(key)
                aRead.open()
                await waitUntilAnyWaitingForLock(db)
                return grants
              },
            },
            creditLedger: createCreditLedgerRepository(t),
          }
        }),
      },
      { at },
    )
    // B: 10 クレジットの消費（応答の完了）。A が読んだあとに始め、残高行で A のコミットを待つ
    const consumptionB = (async () => {
      await aRead.wait()
      return tx.run(async (repos) =>
        ok(await consumeCredits(repos, { userId: alice.id, credits: 10, at })),
      )
    })()
    const [resultA] = await Promise.all([batchA, consumptionB])

    // B は A の失効を反映した残高（500）から引く。ロックがないと、B が失効前の残高 570 を読んで上書きし、A の失効が残高から消える
    expect(resultA).toEqual({ expiredUsers: 1 })
    expect(await db.select().from(creditGrants).orderBy(asc(creditGrants.amount))).toEqual([
      expect.objectContaining({ id: expired.id, remaining: 0 }),
      expect.objectContaining({ id: purchase.id, remaining: 490 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 490 }),
    ])
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'expiration', amount: -70 },
        { type: 'consumption', amount: -10 },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(2)
  })
})
