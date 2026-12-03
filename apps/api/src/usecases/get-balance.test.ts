import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilAnyWaitingForLock } from '@test/helpers/lock'
import { createPaidPurchase } from '@test/helpers/purchase'
import { asc, eq } from 'drizzle-orm'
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
          purchaseId: await createPaidPurchase(db, alice.id),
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

  it('バリアで A→B の順に固定して同じ月の初回の残高参照を同時に行ったとき 後の B は残高行で A のコミットを待ち 付与は 1 回だけで 両方が付与後の残高を返す', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 残高行は作成済みにしておき、B が残高行の FOR UPDATE で待つ状況にする
    await db.insert(creditBalances).values({ userId: alice.id, balance: 0 })
    const aGranted = createBarrier()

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
                await waitUntilAnyWaitingForLock(db)
                return created
              },
            },
            creditLedger: createCreditLedgerRepository(t),
          }
        }),
      },
      { userId: alice.id },
    )
    // B: A の付与のあとに始める。残高行の FOR UPDATE で A のコミットを待ち、付与済みの残高を読む
    // （付与のユニーク制約は、残高行のロックをすり抜けたときの最後の砦として残る）
    const resultB = (async () => {
      await aGranted.wait()
      return balanceOf(alice.id)
    })()

    // 第 3 章の素朴版では、B は A のコミット前の残高 0 を返していた
    expect(await Promise.all([resultA, resultB])).toEqual([{ balance: 100 }, { balance: 100 }])
    expect(await db.select().from(creditGrants)).toHaveLength(1)
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(1)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 100 }),
    ])
  })

  it('バリアで 応答完了の消費（A）が残高行をロック中に 月が変わって初回の残高参照（B）をしたとき B は A のコミットを待ち 消費・失効・今月分の付与がすべて残高に反映される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 過去の月の無償付与（残り 30・失効済み）と、購入分（残り 50・失効なし）
    const [, purchase] = await db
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
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 50,
          remaining: 50,
          grantMonth: null,
          expiresAt: null,
        },
      ])
      .returning()
    if (!purchase) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    // 残高 80 = 過去の月の無償 30 ＋ 購入分 50（今月分はまだ付与されていない）
    await db.insert(creditBalances).values({ userId: alice.id, balance: 80 })
    const aRead = createBarrier()

    // A: 18 クレジットの消費。付与を読んだあと、B が残高行のロック待ちに入るのを確かめてからコミットする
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
    }).run(async (repos) =>
      ok(await consumeCredits(repos, { userId: alice.id, credits: 18, at: new Date() })),
    )
    // B: A が読んだあとに始める。残高行で A のコミットを待ってから、失効と今月分の付与を行う
    const resultB = (async () => {
      await aRead.wait()
      return balanceOf(alice.id)
    })()
    const [, balanceB] = await Promise.all([consumptionA, resultB])

    // 80 − 18（消費）− 30（失効）+ 100（今月分）。ロックがないと B が 80 から計算して A の消費を上書きする
    expect(balanceB).toEqual({ balance: 132 })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 132 }),
    ])
    expect(await db.select().from(creditGrants)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: purchase.id, remaining: 32 })]),
    )
  })

  it('未精算 16 があるときに月次付与したとき 新しい付与の残量は 84 で残高と一致し 台帳に相殺（付与を指す −16）と未精算の解消（付与なし ＋16）が記録される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 前月までに付与を使い切り、さらに 16 を未精算にした状態（今月分はまだ付与されていない）
    await db.insert(creditBalances).values({ userId: alice.id, balance: -16 })

    const result = await balanceOf(alice.id)

    // −16 + 100 = 84。付与の残量も 100 − 16 = 84 にして、残高と一致させる
    expect(result).toEqual({ balance: 84 })
    const [grant] = await db.select().from(creditGrants)
    expect(grant).toMatchObject({ source: 'monthly_free', amount: 100, remaining: 84 })
    // 付与を指す行の合計（100 − 16）= 付与の残量、付与なしの行の合計（+16）= 未精算の解消
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'settlement', amount: -16, creditGrantId: grant?.id }),
      expect.objectContaining({ type: 'overdraft_settled', amount: 16, creditGrantId: null }),
      expect.objectContaining({ type: 'monthly_grant', amount: 100, creditGrantId: grant?.id }),
    ])
  })
})
