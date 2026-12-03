import { truncateAllTables } from '@test/helpers/database'
import { createPaidPurchase } from '@test/helpers/purchase'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { getPgErrorCode } from '@/infrastructure/db/pg-error'
import { creditGrants, purchases, users } from '@/infrastructure/db/schema'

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

  it('無償付与（monthly_free）を付与月・失効日時なしで作ろうとしたとき CHECK 制約で拒否され 購入分は両方なしで作れる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const insertGrant = (grant: Partial<typeof creditGrants.$inferInsert>) =>
      db
        .insert(creditGrants)
        .values({
          userId: alice.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 100,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
          ...grant,
        })
        .then(() => null)
        .catch((e: unknown) => e)

    // 23514: check_violation（付与月がないと月 1 回のユニーク制約が効かず、失効日時がないと失効しない）
    expect(getPgErrorCode(await insertGrant({ grantMonth: null }))).toBe('23514')
    expect(getPgErrorCode(await insertGrant({ expiresAt: null }))).toBe('23514')
    // 購入分は月に紐づかず、失効もしない
    expect(
      await insertGrant({
        source: 'purchase',
        purchaseId: await createPaidPurchase(db, alice.id),
        amount: 500,
        remaining: 500,
        grantMonth: null,
        expiresAt: null,
      }),
    ).toBeNull()
  })

  it('同じ購入に付与を 2 つ作ろうとしたとき ユニーク制約で拒否される', async () => {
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
    const insertPurchaseGrant = () =>
      db
        .insert(creditGrants)
        .values({
          userId: alice.id,
          source: 'purchase',
          purchaseId: purchase.id,
          amount: 500,
          remaining: 500,
        })
        .then(() => null)
        .catch((e: unknown) => e)

    expect(await insertPurchaseGrant()).toBeNull()
    // 23505: unique_violation（支払済みへの条件付き UPDATE をすり抜けた二重付与を止める最後の砦）
    expect(getPgErrorCode(await insertPurchaseGrant())).toBe('23505')
  })

  it('購入分の付与が購入を指さない・無償付与が購入を指すとき CHECK 制約で拒否される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const purchaseId = await createPaidPurchase(db, alice.id)
    const insertGrant = (grant: Partial<typeof creditGrants.$inferInsert>) =>
      db
        .insert(creditGrants)
        .values({ userId: alice.id, source: 'purchase', amount: 500, remaining: 500, ...grant })
        .then(() => null)
        .catch((e: unknown) => e)

    // 23514: check_violation（購入を指さない購入分は、どの購入の付与か追えず、UNIQUE (purchase_id) でも二重付与を止められない）
    expect(getPgErrorCode(await insertGrant({ purchaseId: null }))).toBe('23514')
    expect(
      getPgErrorCode(
        await insertGrant({
          source: 'monthly_free',
          purchaseId,
          amount: 100,
          remaining: 100,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
        }),
      ),
    ).toBe('23514')
  })
})
