import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilWaitingForLock } from '@test/helpers/lock'
import { eq, sql } from 'drizzle-orm'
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

  it('月が変わって残高を参照したとき 前月の無償付与の残りは失効し（台帳に失効を記録）今月分が付与されて 無償分は 100 から始まる（購入分は残る）', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 過去の月の無償付与（残り 30・失効済み）と、購入分（残り 200・失効なし）
    const [lastFree, purchase] = await db
      .insert(creditGrants)
      .values([
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 30,
          grantMonth: '2020-01-01',
          expiresAt: new Date('2020-01-31T15:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'purchase',
          amount: 300,
          remaining: 200,
          grantMonth: null,
          expiresAt: null,
        },
      ])
      .returning()
    if (!lastFree || !purchase) {
      throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    }
    await db.insert(creditBalances).values({ userId: alice.id, balance: 230 })

    const result = await balanceOf(alice.id)

    // 230 − 30（失効）+ 100（今月分）
    expect(result).toEqual({ balance: 300 })
    const grants = await db.select().from(creditGrants)
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: lastFree.id, remaining: 0 }),
        expect.objectContaining({ id: purchase.id, remaining: 200 }),
        expect.objectContaining({ source: 'monthly_free', amount: 100, remaining: 100 }),
      ]),
    )
    expect(grants).toHaveLength(3)
    expect(
      await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.type, 'expiration')),
    ).toEqual([
      expect.objectContaining({ userId: alice.id, amount: -30, creditGrantId: lastFree.id }),
    ])
  })

  it('バリアで A→B の順に固定して同じ月の初回の残高参照を同時に行ったとき 後の B は付与のユニーク制約で A のコミットを待ち 付与は 1 回だけになる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 残高行は作成済みにしておく。ない場合は、B が残高行の主キーで先に待たされ、付与の制約まで届かない
    await db.insert(creditBalances).values({ userId: alice.id, balance: 0 })
    const aGranted = createBarrier()
    const bPid = Promise.withResolvers<number>()

    // A: 今月分の付与を INSERT した直後（未コミット）で止め、B がロック待ちに入ってからコミットする
    const resultA = getBalance(
      {
        tx: createTransactionManager(db, (t) => {
          const creditGrantsA = createCreditGrantRepository(t)
          return {
            creditBalances: createCreditBalanceRepository(t),
            creditGrants: {
              ...creditGrantsA,
              createMonthly: async (grant) => {
                const created = await creditGrantsA.createMonthly(grant)
                aGranted.open()
                await waitUntilWaitingForLock(db, await bPid.promise)
                return created
              },
            },
            creditLedger: createCreditLedgerRepository(t),
          }
        }),
      },
      { userId: alice.id },
    )
    // B: A の付与のあとに始める。自分の pid を A に渡してから、今月分の付与の INSERT に進む（ここで A を待つ）
    const resultB = (async () => {
      await aGranted.wait()
      return getBalance(
        {
          tx: createTransactionManager(db, (t) => {
            const creditGrantsB = createCreditGrantRepository(t)
            return {
              creditBalances: createCreditBalanceRepository(t),
              creditGrants: {
                ...creditGrantsB,
                createMonthly: async (grant) => {
                  const { rows } = await t.execute<{ pid: number }>(
                    sql`SELECT pg_backend_pid() AS pid`,
                  )
                  const pid = rows[0]?.pid
                  if (pid === undefined) {
                    // A が pid を待ち続けて固まらないよう、A 側にも失敗を伝える
                    const error = new Error('準備: B の pg_backend_pid() が取得できませんでした')
                    bPid.reject(error)
                    throw error
                  }
                  bPid.resolve(pid)
                  return creditGrantsB.createMonthly(grant)
                },
              },
              creditLedger: createCreditLedgerRepository(t),
            }
          }),
        },
        { userId: alice.id },
      )
    })()

    // B は A のコミット前に残高 0 を読んでいて、付与が衝突したので上書きもせず、その古い値を返す。
    // 第 4 章で残高行をロックしてから読むようにしたら、B も 100 を返す
    expect(await Promise.all([resultA, resultB])).toEqual([{ balance: 100 }, { balance: 0 }])
    expect(await db.select().from(creditGrants)).toHaveLength(1)
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(1)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 100 }),
    ])
  })
})
