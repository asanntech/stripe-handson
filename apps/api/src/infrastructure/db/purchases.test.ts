import { truncateAllTables } from '@test/helpers/database'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { getPgErrorCode } from '@/infrastructure/db/pg-error'
import { purchases, users } from '@/infrastructure/db/schema'

describe('purchases の制約', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('Checkout Session の ID と URL の片方だけを保存しようとしたとき 制約違反になり 両方そろえれば保存できる', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [purchase] = await db
      .insert(purchases)
      .values({
        userId: alice.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'pending',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
      })
      .returning()
    if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')
    const updateSession = (session: {
      checkoutSessionId: string | null
      checkoutUrl: string | null
    }) =>
      db
        .update(purchases)
        .set(session)
        .where(eq(purchases.id, purchase.id))
        .then(() => null)
        .catch((e: unknown) => e)

    // 23514: check_violation（片方だけだと「未保存」と読まれ、Stripe を呼び直してしまう）
    expect(
      getPgErrorCode(await updateSession({ checkoutSessionId: 'cs_test_1', checkoutUrl: null })),
    ).toBe('23514')
    expect(
      getPgErrorCode(
        await updateSession({
          checkoutSessionId: null,
          checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
        }),
      ),
    ).toBe('23514')
    expect(
      await updateSession({
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      }),
    ).toBeNull()
  })

  it('同じ Checkout Session ID を 2 つの購入に保存しようとしたとき ユニーク制約で拒否される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const insertPurchase = (idempotencyKey: string) =>
      db
        .insert(purchases)
        .values({
          userId: alice.id,
          idempotencyKey,
          status: 'pending',
          packId: 'small',
          credits: 500,
          amountJpy: 500,
          checkoutSessionId: 'cs_test_1',
          checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
        })
        .then(() => null)
        .catch((e: unknown) => e)

    expect(await insertPurchase('6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11')).toBeNull()
    // 23505: unique_violation（セッション 1 つは購入 1 件のもの。2 件に紐づくと、決済の完了をどちらに反映するか決まらない）
    expect(getPgErrorCode(await insertPurchase('0b7e9a7c-5d2f-4b8e-a1c3-9f6d2e4b7a10'))).toBe(
      '23505',
    )
  })

  it('同じ支払いの ID を 2 つの購入に保存しようとしたとき ユニーク制約で拒否される', async () => {
    const [alice] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!alice) throw new Error('準備: users の INSERT が行を返しませんでした')
    const insertPurchase = (idempotencyKey: string) =>
      db
        .insert(purchases)
        .values({
          userId: alice.id,
          idempotencyKey,
          status: 'paid',
          packId: 'small',
          credits: 500,
          amountJpy: 500,
          paymentIntentId: 'pi_test_1',
        })
        .then(() => null)
        .catch((e: unknown) => e)

    expect(await insertPurchase('6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11')).toBeNull()
    // 23505: unique_violation（支払い 1 つは購入 1 件のもの。2 件に紐づくと、返金をどちらに反映するか決まらない）
    expect(getPgErrorCode(await insertPurchase('0b7e9a7c-5d2f-4b8e-a1c3-9f6d2e4b7a10'))).toBe(
      '23505',
    )
  })
})
