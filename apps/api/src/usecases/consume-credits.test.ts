import { truncateAllTables } from '@test/helpers/database'
import { createPaidPurchase } from '@test/helpers/purchase'
import { asc, eq } from 'drizzle-orm'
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
import { consumeCredits } from './consume-credits'
import { grantMonthlyCredits } from './grant-monthly-credits'

describe('クレジットの消費（consumeCredits）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  const repositories = {
    creditBalances: createCreditBalanceRepository(db),
    creditGrants: createCreditGrantRepository(db),
    creditLedger: createCreditLedgerRepository(db),
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('複数の付与があるとき 失効が早い付与（無償）から先に消費され 足りない分は購入分から引かれる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 購入分（失効なし）を先に作っても、失効が早い無償分から消費される
    const [purchase, free] = await db
      .insert(creditGrants)
      .values([
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 500,
          remaining: 500,
          grantMonth: null,
          expiresAt: null,
          createdAt: new Date('2026-11-01T00:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 10,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
          createdAt: new Date('2026-11-02T00:00:00Z'),
        },
      ])
      .returning()
    if (!purchase || !free) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.id, balance: 510 })

    await consumeCredits(repositories, {
      userId: alice.id,
      credits: 18,
      at: new Date('2026-11-15T00:00:00Z'),
    })

    // 無償分 10 を使い切り、残り 8 を購入分から引く
    expect(await db.select().from(creditGrants).orderBy(asc(creditGrants.createdAt))).toEqual([
      expect.objectContaining({ id: purchase.id, remaining: 492 }),
      expect.objectContaining({ id: free.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: 492 }),
    ])
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'consumption', amount: -10, creditGrantId: free.id }),
      expect.objectContaining({ type: 'consumption', amount: -8, creditGrantId: purchase.id }),
    ])
  })

  it('失効日時を過ぎた付与に残量があるとき（失効バッチ未実行）その付与からは消費せず 消費の前に失効させる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 生成中に月をまたいだ場合など、前月の無償付与がまだ失効処理されずに残っている
    const [expired, purchase] = await db
      .insert(creditGrants)
      .values([
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 50,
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
    await db.insert(creditBalances).values({ userId: alice.id, balance: 550 })

    await consumeCredits(repositories, {
      userId: alice.id,
      credits: 18,
      at: new Date('2026-11-01T00:00:00Z'),
    })

    expect(await db.select().from(creditGrants)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: expired.id, remaining: 0 }),
        expect.objectContaining({ id: purchase.id, remaining: 482 }),
      ]),
    )
    // 消費は購入分からだけ。失効した付与の残り 50 は、消費ではなく失効として記録される
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'expiration', amount: -50, creditGrantId: expired.id }),
      expect.objectContaining({ type: 'consumption', amount: -18, creditGrantId: purchase.id }),
    ])
  })

  it('消費が付与の残量の合計を超えたとき 付与は 0 まで引かれ 残高はマイナス（未精算）になり 台帳に付与なしの未精算（overdraft）が記録される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [free] = await db
      .insert(creditGrants)
      .values({
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 10,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      })
      .returning()
    if (!free) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: alice.id, balance: 10 })

    await consumeCredits(repositories, {
      userId: alice.id,
      credits: 18,
      at: new Date('2026-11-15T00:00:00Z'),
    })

    // 付与の残量 10 を使い切り、足りない 8 は未精算（残高 −8。次回の付与・購入で相殺する）
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: free.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: -8 }),
    ])
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'consumption', amount: -10, creditGrantId: free.id }),
      expect.objectContaining({ type: 'overdraft', amount: -8, creditGrantId: null }),
    ])
  })

  it('すでに残高がマイナスのとき（同時送信の後発）消費で −上限（−20）を超える分は引かずに 台帳に切り捨て（write_off）として記録される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 先に完了した送信で、付与を使い切って残高が −13 になった状態
    await db.insert(creditGrants).values({
      userId: alice.id,
      source: 'monthly_free',
      amount: 100,
      remaining: 0,
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })
    await db.insert(creditBalances).values({ userId: alice.id, balance: -13 })

    await consumeCredits(repositories, {
      userId: alice.id,
      credits: 18,
      at: new Date('2026-11-15T00:00:00Z'),
    })

    // −13 − 18 = −31 になるところを −20 で止める（7 を引き、11 を切り捨て）
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: -20 }),
    ])
    // 未精算は不足分の全量で記録し、切り捨てた分を戻す（台帳の合計 −18 + 11 = −7 が残高の変化と一致する）
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'overdraft', amount: -18, creditGrantId: null }),
      expect.objectContaining({ type: 'write_off', amount: 11, creditGrantId: null }),
    ])
  })

  it('失効日時を過ぎて未処理の付与が残高に含まれたまま 月をまたいで消費が完了したとき 先に失効させてから超過上限を判定し その後の残高参照も CHECK 違反にならない', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 11 月分の残り 30。失効日時（12/1 0:00 JST）を過ぎたが、まだ誰もアクセスしておらず失効処理されていない
    const [november] = await db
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
    if (!november) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    // 残高 30 には、もう使えない 11 月分の 30 が含まれている
    await db.insert(creditBalances).values({ userId: alice.id, balance: 30 })
    const december1 = new Date('2026-11-30T15:00:20Z')

    // 11/30 23:59:50 JST に送信し、生成中に月が変わって 12/1 0:00:20 JST に 25 クレジットで完了した
    await consumeCredits(repositories, { userId: alice.id, credits: 25, at: december1 })

    // 使える残高は 0。11 月分を失効させ、25 のうち 20 を未精算、5 を切り捨てる
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: november.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.id, balance: -20 }),
    ])
    expect(
      await db.select().from(creditLedgerEntries).orderBy(asc(creditLedgerEntries.amount)),
    ).toEqual([
      expect.objectContaining({ type: 'expiration', amount: -30, creditGrantId: november.id }),
      expect.objectContaining({ type: 'overdraft', amount: -25, creditGrantId: null }),
      expect.objectContaining({ type: 'write_off', amount: 5, creditGrantId: null }),
    ])

    // 12/1 9:00 JST に残高を参照: 失効済みなので二重に引かれず、12 月分が付与される（−20 + 100）
    expect(
      await grantMonthlyCredits(repositories, {
        userId: alice.id,
        at: new Date('2026-12-01T00:00:00Z'),
      }),
    ).toEqual({ balance: 80 })
  })

  it('未精算を相殺した月の付与を使い切って月をまたいだとき 前月の未精算は再び引かれず 新しい月は 100 から始まる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    // 11 月までに 16 を未精算にした状態
    await db.insert(creditBalances).values({ userId: alice.id, balance: -16 })

    // 12 月の初回アクセスで付与（100 から未精算 16 を相殺して残量 84・残高 84）し、84 を使い切る
    await grantMonthlyCredits(repositories, {
      userId: alice.id,
      at: new Date('2026-12-01T00:00:00Z'),
    })
    await consumeCredits(repositories, {
      userId: alice.id,
      credits: 84,
      at: new Date('2026-12-15T00:00:00Z'),
    })

    // 1 月の初回アクセス: 12 月分の残量は 0 なので失効はなく、1 月分の 100 から始まる
    // （相殺しないと 12 月分の残量に 16 が残り、その失効で再び −16 から始まる）
    expect(
      await grantMonthlyCredits(repositories, {
        userId: alice.id,
        at: new Date('2027-01-01T00:00:00Z'),
      }),
    ).toEqual({ balance: 100 })
    expect(
      await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.type, 'expiration')),
    ).toEqual([])
  })
})
