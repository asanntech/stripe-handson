import { truncateAllTables } from '@test/helpers/database'
import { createPaidPurchase } from '@test/helpers/purchase'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { creditGrants, purchases, users } from '@/infrastructure/db/schema'

describe('CreditGrantRepository: 月次付与の作成', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('月次付与を作成したとき 無償の付与として 指定した付与額・残量・付与月・失効日時で保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')

    // 残量は付与額から未精算の相殺額を引いた値（相殺がなければ付与額と同じ）
    const created = await createCreditGrantRepository(db).createMonthly({
      userId: alice.id,
      amount: 100,
      remaining: 84,
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })

    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({
        id: created?.id,
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 84,
        grantMonth: '2026-11-01',
        expiresAt: new Date('2026-11-30T15:00:00Z'),
      }),
    ])
  })
})

describe('CreditGrantRepository: 購入分の付与の作成', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('購入分の付与を作成したとき 有償・失効なしの付与として 購入を指し 指定した付与額・残量で保存される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [purchase] = await db
      .insert(purchases)
      .values({
        userId: alice.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'paid',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
      })
      .returning()
    if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')

    // 残量は付与額から未精算の相殺額を引いた値（相殺がなければ付与額と同じ）
    const created = await createCreditGrantRepository(db).createPurchase({
      userId: alice.id,
      purchaseId: purchase.id,
      amount: 500,
      remaining: 490,
    })

    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({
        id: created.id,
        userId: alice.id,
        source: 'purchase',
        purchaseId: purchase.id,
        amount: 500,
        remaining: 490,
        grantMonth: null,
        expiresAt: null,
      }),
    ])
  })
})

describe('CreditGrantRepository: 有効な付与の取得', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('有効な付与を取得したとき 残量があり失効前のものだけが 失効が早い順 → 失効なしの作成順で返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [bob] = await db.insert(users).values({ name: 'bob' }).returning()
    if (!bob) throw new Error('準備: users の INSERT が行を返しませんでした')
    const now = new Date('2026-11-15T00:00:00Z')
    const inserted = await db
      .insert(creditGrants)
      .values([
        // 購入分（失効なし）。新しい方を先に INSERT しても、作成順で返る
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 500,
          remaining: 500,
          grantMonth: null,
          expiresAt: null,
          createdAt: new Date('2026-11-10T00:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 300,
          remaining: 200,
          grantMonth: null,
          expiresAt: null,
          createdAt: new Date('2026-10-20T00:00:00Z'),
        },
        // 今月の無償付与（失効が最も早い）
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 40,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
          createdAt: new Date('2026-11-01T00:00:00Z'),
        },
        // 返らないもの: 失効日時を過ぎた（残量あり）/ 残量 0 / 他のユーザーの付与
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 30,
          grantMonth: '2026-10-01',
          expiresAt: new Date('2026-10-31T15:00:00Z'),
          createdAt: new Date('2026-10-01T00:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, alice.id),
          amount: 100,
          remaining: 0,
          grantMonth: null,
          expiresAt: null,
          createdAt: new Date('2026-09-01T00:00:00Z'),
        },
        {
          userId: bob.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 100,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
          createdAt: new Date('2026-11-01T00:00:00Z'),
        },
      ])
      .returning()
    const [newerPurchase, olderPurchase, free] = inserted
    if (!newerPurchase || !olderPurchase || !free) {
      throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    }

    const grants = await createCreditGrantRepository(db).findActive({ userId: alice.id, at: now })

    expect(grants).toEqual([
      { grantId: free.id, remaining: 40 },
      { grantId: olderPurchase.id, remaining: 200 },
      { grantId: newerPurchase.id, remaining: 500 },
    ])
  })

  it('失効日時ちょうどの時点で取得したとき その付与は返らない', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    await db.insert(creditGrants).values({
      userId: alice.id,
      source: 'monthly_free',
      amount: 100,
      remaining: 100,
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })

    const grants = await createCreditGrantRepository(db).findActive({
      userId: alice.id,
      at: new Date('2026-11-30T15:00:00Z'),
    })

    expect(grants).toEqual([])
  })
})

describe('CreditGrantRepository: 残量の上書き', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('計算した残量で付与を上書きしたとき 次に取得すると その残量で返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const repository = createCreditGrantRepository(db)
    const created = await repository.createMonthly({
      userId: alice.id,
      amount: 100,
      remaining: 100,
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })

    if (!created) throw new Error('準備: 月次付与が作られませんでした')
    const { id } = created

    await repository.updateRemaining({ grantId: id, remaining: 67 })

    expect(
      await repository.findActive({ userId: alice.id, at: new Date('2026-11-15T00:00:00Z') }),
    ).toEqual([{ grantId: id, remaining: 67 }])
  })
})

describe('CreditGrantRepository: 失効した付与の取得', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('失効した付与を取得したとき 失効日時を過ぎて残量があるものだけが返る', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [bob] = await db.insert(users).values({ name: 'bob' }).returning()
    if (!bob) throw new Error('準備: users の INSERT が行を返しませんでした')
    const now = new Date('2026-11-01T00:00:00Z')
    const inserted = await db
      .insert(creditGrants)
      .values([
        // 返るもの: 失効日時を過ぎて残量がある / 失効日時ちょうど（findActive では返らない側）
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 30,
          grantMonth: '2026-09-01',
          expiresAt: new Date('2026-09-30T15:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 40,
          grantMonth: '2026-10-01',
          expiresAt: now,
        },
        // 返らないもの: 失効済みで残量 0 / 失効前 / 失効なし（購入分）/ 他のユーザーの付与
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 0,
          grantMonth: '2026-08-01',
          expiresAt: new Date('2026-08-31T15:00:00Z'),
        },
        {
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 100,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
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
        {
          userId: bob.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 50,
          grantMonth: '2026-10-01',
          expiresAt: now,
        },
      ])
      .returning()
    const [september, october] = inserted
    if (!september || !october) {
      throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    }

    const grants = await createCreditGrantRepository(db).findExpired({ userId: alice.id, at: now })

    expect(grants).toEqual(
      expect.arrayContaining([
        { grantId: september.id, remaining: 30 },
        { grantId: october.id, remaining: 40 },
      ]),
    )
    expect(grants).toHaveLength(2)
  })
})

describe('CreditGrantRepository: 失効対象のユーザーの取得の実行計画', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })
  // auto_explain の出力をクライアントへの NOTICE として受け取る（接続ごとに登録する）
  const notices: string[] = []
  db.$client.on('connect', (client) => {
    client.on('notice', (notice) => notices.push(notice.message ?? ''))
  })

  beforeEach(async () => {
    await truncateAllTables(db)
    notices.length = 0
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('失効対象のユーザーを取得するとき 「失効対象（残量あり）」の部分インデックスを使う', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    await db.insert(creditGrants).values([
      {
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 0,
        grantMonth: '2026-09-01',
        expiresAt: new Date('2026-09-30T15:00:00Z'),
      },
      {
        userId: alice.id,
        source: 'monthly_free',
        amount: 100,
        remaining: 70,
        grantMonth: '2026-10-01',
        expiresAt: new Date('2026-10-31T15:00:00Z'),
      },
    ])

    // 本物のリポジトリのクエリの実行計画を、auto_explain で取り出す（テストに SQL を書き写さない）
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL auto_explain.log_min_duration = 0`)
      await tx.execute(sql`SET LOCAL auto_explain.log_level = 'notice'`)
      // 行が少ないとシーケンシャルスキャンの方が安いので、インデックスが使える状態かだけを見る
      await tx.execute(sql`SET LOCAL enable_seqscan = off`)
      await createCreditGrantRepository(tx).findUserIdsWithExpired({
        at: new Date('2026-11-01T00:00:00Z'),
        limit: 100,
      })
    })

    const plan = notices.find((notice) => notice.includes('credit_grants'))
    expect(plan).toContain('credit_grants_overdue_idx')
  })
})
