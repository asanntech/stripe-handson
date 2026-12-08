import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilAnyWaitingForLock } from '@test/helpers/lock'
import Stripe from 'stripe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { ok } from '@/domain/result'
import { createDb } from '@/infrastructure/db/client'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { createPurchaseRepository } from '@/infrastructure/db/purchase-repository'
import {
  creditBalances,
  creditGrants,
  creditLedgerEntries,
  purchases,
  stripeEvents,
  users,
} from '@/infrastructure/db/schema'
import { createStripeEventInboxRepository } from '@/infrastructure/db/stripe-event-inbox-repository'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { StripeWebhookVerifier } from '@/infrastructure/payment/stripe-webhook'
import { consumeCredits } from './consume-credits'
import { processNextStripeEvent } from './process-next-stripe-event'

// ダッシュボードでの返金（charge.refunded）の処理。運営者が Stripe で全額返金したあと、受信箱のワーカーがアプリに反映する
describe('受信箱のイベントの処理: 返金（processNextStripeEvent）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  // イベント本体の読み替えは通信しないので実物を使う（署名の検証はしない）
  const processNext = () =>
    processNextStripeEvent({
      stripeWebhook: new StripeWebhookVerifier(new Stripe('sk_test_dummy'), {
        secret: 'whsec_test_secret',
      }),
      tx: createTransactionManager(db, (t) => ({
        stripeEvents: createStripeEventInboxRepository(t),
        purchases: createPurchaseRepository(t),
        creditBalances: createCreditBalanceRepository(t),
        creditGrants: createCreditGrantRepository(t),
        creditLedger: createCreditLedgerRepository(t),
      })),
    })

  // Checkout の完了を処理済みの購入（支払いの ID を保存してある）と、その購入分の付与・残高。
  // 付与の残量と残高は、返金までにどれだけ使ったかで変える（既定は未使用）
  const createPaidPurchase = async ({
    remaining = 500,
    balance = 500,
  }: {
    remaining?: number
    balance?: number
  } = {}) => {
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [purchase] = await db
      .insert(purchases)
      .values({
        userId: user.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'paid',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
        paymentIntentId: 'pi_test_1',
      })
      .returning()
    if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')
    const [grant] = await db
      .insert(creditGrants)
      .values({
        userId: user.id,
        source: 'purchase',
        purchaseId: purchase.id,
        amount: 500,
        remaining,
      })
      .returning()
    if (!grant) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: user.id, balance })
    return { purchase, grant }
  }

  // Stripe が送ってくる charge.refunded の形（全額返金。Charge は支払いの ID だけを持つ）
  const chargeRefunded = (eventId: string, paymentIntentId: string) => ({
    eventId,
    type: 'charge.refunded',
    payload: {
      id: eventId,
      object: 'event',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          object: 'charge',
          payment_intent: paymentIntentId,
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    },
    status: 'pending' as const,
  })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('支払済みの購入の charge.refunded を処理したとき 購入を「返金済み」にしてイベントを「処理済み」にする', async () => {
    const { purchase } = await createPaidPurchase()
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: purchase.id, status: 'refunded' }),
    ])
    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_2', status: 'processed' }),
    ])
  })

  it('charge.refunded を処理したとき 購入の付与の残量から購入のクレジット数を引いて台帳に返金を記録し、残高を減らす', async () => {
    // 未使用の購入（付与の残量 500・残高 500）
    const { purchase, grant } = await createPaidPurchase()
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, amount: 500, remaining: 0 }),
    ])
    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: purchase.userId,
        type: 'refund',
        amount: -500,
        creditGrantId: grant.id,
      }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: 0 }),
    ])
  })

  it('支払いの ID の購入がまだない（Checkout の完了より先に返金が届いた）とき 書き込みをロールバックし、試行回数と最後のエラーを記録して「未処理」のまま残す', async () => {
    // Checkout の完了をまだ処理していない購入（支払いの ID が未保存）
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [purchase] = await db
      .insert(purchases)
      .values({
        userId: user.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'pending',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
      })
      .returning()
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('failed')

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({
        eventId: 'evt_test_2',
        status: 'pending',
        attempts: 1,
        lastError: expect.stringContaining('pi_test_1'),
        processedAt: null,
      }),
    ])
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: purchase?.id, status: 'pending' }),
    ])
    expect(await db.select().from(creditLedgerEntries)).toEqual([])
  })

  it('返金済みの購入の charge.refunded が別のイベント（event_id 違い）で届いたとき クレジットを二重に取り消さず「処理済み」にする', async () => {
    const { purchase } = await createPaidPurchase()
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))
    expect(await processNext()).toBe('processed')
    // 同じ返金の通知が、別のイベントとしてもう一度届く
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_3', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual([{ type: 'refund', amount: -500 }])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: 0 }),
    ])
    expect(await db.select().from(stripeEvents)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventId: 'evt_test_3', status: 'processed' }),
      ]),
    )
  })

  it('付与の残量が足りない（使用済みの購入が返金された）とき 残量だけを取り消し、足りない分を未精算として残高をマイナスにする', async () => {
    // 500 のうち 10 を使った購入（付与の残量 490・残高 490）
    const { purchase, grant } = await createPaidPurchase({ remaining: 490, balance: 490 })
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    // 付与の残量は 0 未満にしない
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 0 }),
    ])
    // 返金（付与を指す）で残量を、未精算（付与なし）で足りない分を記録する。合計は −500（残高の変化と一致）
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount, creditGrantId }) => ({
        type,
        amount,
        creditGrantId,
      })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'refund', amount: -490, creditGrantId: grant.id },
        { type: 'overdraft', amount: -10, creditGrantId: null },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(2)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: -10 }),
    ])
  })

  it('購入分を使い切ってから返金されたとき 付与から取り消す分がないので返金の行は記録せず、未精算と切り捨てだけを記録する', async () => {
    // 500 をすべて使った購入（付与の残量 0・残高 0）
    const { purchase, grant } = await createPaidPurchase({ remaining: 0, balance: 0 })
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    // 金額 0 の返金の行は残さない（失効・未精算・切り捨てと同じく、0 のときは記録しない）
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'overdraft', amount: -500 },
        { type: 'write_off', amount: 480 },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(2)
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: -20 }),
    ])
  })

  it('取り消せない分が超過上限を超えるとき 残高は −20 まで未精算にし、超えた分を切り捨てとして記録する', async () => {
    // 500 のうち 480 を使った購入（付与の残量 20・残高 20）。取り消せない 480 をすべて未精算にすると残高 −460 で −20 を下回る
    const { purchase, grant } = await createPaidPurchase({ remaining: 20, balance: 20 })
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    // 未精算は不足分の全量（−480）、切り捨ては戻す分（+460）。台帳の合計 −40 が残高の変化（20 → −20）と一致する
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount, creditGrantId }) => ({
        type,
        amount,
        creditGrantId,
      })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'refund', amount: -20, creditGrantId: grant.id },
        { type: 'overdraft', amount: -480, creditGrantId: null },
        { type: 'write_off', amount: 460, creditGrantId: null },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(3)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: -20 }),
    ])
  })

  it('失効日時を過ぎた付与に残量があるとき（失効バッチ未実行）先に失効させてから 超過上限を判定する', async () => {
    // 500 のうち 30 を使った購入（付与の残量 470）
    const { purchase, grant } = await createPaidPurchase({ remaining: 470, balance: 500 })
    // 前月の無償付与の残り 30 が、まだ失効処理されずに残高に含まれている（残高 500 = 470 + 30）
    const [expired] = await db
      .insert(creditGrants)
      .values({
        userId: purchase.userId,
        source: 'monthly_free',
        amount: 100,
        remaining: 30,
        grantMonth: '2026-10-01',
        expiresAt: new Date('2026-10-31T15:00:00Z'),
      })
      .returning()
    if (!expired) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    // 失効前の残高 500 のまま判定すると、返金後の残高 0 から あとの失効（−30）で −20 を下回ってしまう。
    // 先に失効させた残高 470 から 500 を引くので、−20 を超える 10 を切り捨てる
    expect(await db.select().from(creditGrants)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: expired.id, remaining: 0 }),
        expect.objectContaining({ id: grant.id, remaining: 0 }),
      ]),
    )
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount, creditGrantId }) => ({
        type,
        amount,
        creditGrantId,
      })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'expiration', amount: -30, creditGrantId: expired.id },
        { type: 'refund', amount: -470, creditGrantId: grant.id },
        { type: 'overdraft', amount: -30, creditGrantId: null },
        { type: 'write_off', amount: 10, creditGrantId: null },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(4)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: -20 }),
    ])
  })

  it('バリアで消費の Tx（A）が残高行をロック中に charge.refunded（B）を処理したとき B は A のコミットを待ち、消費後の残量から取り消す', async () => {
    // 未使用の購入（付与の残量 500・残高 500）
    const { purchase, grant } = await createPaidPurchase()
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))
    const aRead = createBarrier()

    // A: 10 クレジットの消費（応答の完了）。付与を読んだあと、B が残高行のロック待ちに入るのを確かめてからコミットする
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
      ok(await consumeCredits(repos, { userId: purchase.userId, credits: 10, at: new Date() })),
    )
    // B: A が読んだあとに始める。残高行で A のコミットを待ってから、付与の残量を読んで取り消す
    const refundB = (async () => {
      await aRead.wait()
      return processNext()
    })()
    const [, resultB] = await Promise.all([consumptionA, refundB])

    // 消費後の残量 490 を取り消し、使われた 10 は未精算（500 − 10 − 500 = −10）。
    // ロックがないと、B が消費前の残量 500 を読んで取り消し、A の消費（残量・残高の上書き）と食い違う
    expect(resultB).toBe('processed')
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ id: grant.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: -10 }),
    ])
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'consumption', amount: -10 },
        { type: 'refund', amount: -490 },
        { type: 'overdraft', amount: -10 },
      ]),
    )
  })

  it('購入の時点で未精算を相殺していた購入が返金されたとき 相殺で解消した未精算が元に戻る', async () => {
    // 未精算 20（残高 −20）のユーザーが、500 クレジットの購入を決済する
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    await db.insert(creditBalances).values({ userId: user.id, balance: -20 })
    const [purchase] = await db
      .insert(purchases)
      .values({
        userId: user.id,
        idempotencyKey: '6f1c1a4e-2a43-4f0e-9a52-3c2d1b0e8f11',
        status: 'pending',
        packId: 'small',
        credits: 500,
        amountJpy: 500,
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      })
      .returning()
    if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')
    await db.insert(stripeEvents).values({
      eventId: 'evt_test_1',
      type: 'checkout.session.completed',
      payload: {
        id: 'evt_test_1',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_1',
            object: 'checkout.session',
            client_reference_id: purchase.id,
            payment_status: 'paid',
            payment_intent: 'pi_test_1',
          },
        },
      },
      status: 'pending',
    })
    // 決済の完了で、未精算 20 を購入の付与から相殺する（付与の残量 480・残高 480）
    expect(await processNext()).toBe('processed')
    await db.insert(stripeEvents).values(chargeRefunded('evt_test_2', 'pi_test_1'))

    expect(await processNext()).toBe('processed')

    // 付与からは残量 480 を取り消し、返金されたクレジットで払っていた未精算 20 は未精算に戻る（残高 −20）
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount }) => ({ type, amount })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'purchase', amount: 500 },
        { type: 'settlement', amount: -20 },
        { type: 'overdraft_settled', amount: 20 },
        { type: 'refund', amount: -480 },
        { type: 'overdraft', amount: -20 },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(5)
    expect(await db.select().from(creditGrants)).toEqual([
      expect.objectContaining({ purchaseId: purchase.id, remaining: 0 }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: user.id, balance: -20 }),
    ])
  })
})
