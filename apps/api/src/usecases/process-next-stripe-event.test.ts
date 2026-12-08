import { type Barrier, createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilAnyWaitingForLock } from '@test/helpers/lock'
import Stripe from 'stripe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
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
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'
import { processNextStripeEvent } from './process-next-stripe-event'

describe('受信箱のイベントの処理（processNextStripeEvent）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  // イベント本体の読み替えは通信しないので実物を使う（署名の検証はしない）
  // pause を渡すと、購入を支払済みにする直前（イベントの行をロックしたあと）で止まる（競合テスト用）
  const processNext = (pause?: { claimed: Barrier; release: Barrier }) =>
    processNextStripeEvent({
      stripeWebhook: new StripeWebhookVerifier(new Stripe('sk_test_dummy'), {
        secret: 'whsec_test_secret',
      }),
      tx: createTransactionManager(db, (t) => ({
        stripeEvents: createStripeEventInboxRepository(t),
        purchases: pausedBeforeMarkPaid(createPurchaseRepository(t), pause),
        creditBalances: createCreditBalanceRepository(t),
        creditGrants: createCreditGrantRepository(t),
        creditLedger: createCreditLedgerRepository(t),
      })),
    })

  const pausedBeforeMarkPaid = (
    repository: PurchaseRepository,
    pause?: { claimed: Barrier; release: Barrier },
  ): PurchaseRepository =>
    pause === undefined
      ? repository
      : {
          ...repository,
          markPaid: async (payment) => {
            pause.claimed.open()
            await pause.release.wait()
            return repository.markPaid(payment)
          },
        }

  const createPendingPurchase = async () => {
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
        checkoutSessionId: 'cs_test_1',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1',
      })
      .returning()
    if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')
    return purchase
  }

  // Stripe が送ってくる checkout.session.completed の形（セッション作成時に client_reference_id に購入 ID を入れている）
  const checkoutCompleted = (eventId: string, purchaseId: string) => ({
    eventId,
    type: 'checkout.session.completed',
    payload: {
      id: eventId,
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          object: 'checkout.session',
          client_reference_id: purchaseId,
          payment_status: 'paid',
          payment_intent: 'pi_test_1',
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

  it('未処理のイベントがないとき 何もせず「処理なし」を返す', async () => {
    expect(await processNext()).toBe('empty')
  })

  it('処理対象外の種類のイベントを処理したとき 「処理済み」にする', async () => {
    await db.insert(stripeEvents).values({
      eventId: 'evt_test_1',
      type: 'customer.created',
      payload: { id: 'evt_test_1', type: 'customer.created' },
      status: 'pending',
    })

    expect(await processNext()).toBe('processed')

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({
        eventId: 'evt_test_1',
        status: 'processed',
        processedAt: expect.any(Date),
      }),
    ])
    // 処理済みは取り直さない
    expect(await processNext()).toBe('empty')
  })

  it('checkout.session.completed を処理したとき 購入を「支払済み」にしてイベントを「処理済み」にする', async () => {
    const purchase = await createPendingPurchase()
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))

    expect(await processNext()).toBe('processed')

    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: purchase.id, status: 'paid' }),
    ])
    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_1', status: 'processed' }),
    ])
  })

  it('checkout.session.completed を処理したとき 購入に支払いの ID を保存する（返金のイベントから購入を引くため）', async () => {
    const purchase = await createPendingPurchase()
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))

    expect(await processNext()).toBe('processed')

    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: purchase.id, paymentIntentId: 'pi_test_1' }),
    ])
  })

  it('checkout.session.completed を処理したとき 購入のクレジット数で有償・失効なしの付与と台帳を作り、残高を増やす', async () => {
    const purchase = await createPendingPurchase()
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))

    expect(await processNext()).toBe('processed')

    const [grant] = await db.select().from(creditGrants)
    expect(grant).toEqual(
      expect.objectContaining({
        userId: purchase.userId,
        source: 'purchase',
        purchaseId: purchase.id,
        amount: 500,
        remaining: 500,
        grantMonth: null,
        expiresAt: null,
      }),
    )
    expect(await db.select().from(creditLedgerEntries)).toEqual([
      expect.objectContaining({
        userId: purchase.userId,
        type: 'purchase',
        amount: 500,
        creditGrantId: grant?.id,
      }),
    ])
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: 500 }),
    ])
  })

  it('残高がマイナス（未精算）のときに購入を処理したとき 未精算分を購入の付与の残量から相殺し、台帳に相殺と未精算の解消を記録する', async () => {
    const purchase = await createPendingPurchase()
    // 未精算 12 クレジット（付与の残量で足りずに残高をマイナスにした消費のあと）
    await db.insert(creditBalances).values({ userId: purchase.userId, balance: -12 })
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))

    expect(await processNext()).toBe('processed')

    // 残高はすでにマイナスで引いてあるので、付与の残量だけを減らして残高と一致させる
    const [grant] = await db.select().from(creditGrants)
    expect(grant).toEqual(expect.objectContaining({ amount: 500, remaining: 488 }))
    expect(
      (await db.select().from(creditLedgerEntries)).map(({ type, amount, creditGrantId }) => ({
        type,
        amount,
        creditGrantId,
      })),
    ).toEqual(
      expect.arrayContaining([
        { type: 'purchase', amount: 500, creditGrantId: grant?.id },
        { type: 'settlement', amount: -12, creditGrantId: grant?.id },
        { type: 'overdraft_settled', amount: 12, creditGrantId: null },
      ]),
    )
    expect(await db.select().from(creditLedgerEntries)).toHaveLength(3)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: 488 }),
    ])
  })

  it('すでに「支払済み」の購入の完了イベント（event_id 違い）を処理したとき 二重に付与せず「処理済み」にする', async () => {
    const purchase = await createPendingPurchase()
    // 同じセッションの完了が別のイベントとして 2 回届いた（event_id が違うので受信箱の UNIQUE では止まらない）
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_2', purchase.id))

    expect(await processNext()).toBe('processed')
    expect(await processNext()).toBe('processed')

    expect(await db.select().from(creditGrants)).toHaveLength(1)
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: purchase.userId, balance: 500 }),
    ])
    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_1', status: 'processed' }),
      expect.objectContaining({ eventId: 'evt_test_2', status: 'processed' }),
    ])
  })

  it('購入が見つからないイベントの処理で例外が起きたとき 書き込みをロールバックし、別の Tx で試行回数と最後のエラーを記録して「未処理」のまま残す', async () => {
    const purchase = await createPendingPurchase()
    // 存在しない購入 ID を記録したセッション（別環境のセッションなど）
    await db
      .insert(stripeEvents)
      .values(checkoutCompleted('evt_test_1', '00000000-0000-4000-8000-0000000000ff'))

    expect(await processNext()).toBe('failed')

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({
        eventId: 'evt_test_1',
        status: 'pending',
        attempts: 1,
        lastError: expect.stringContaining('00000000-0000-4000-8000-0000000000ff'),
        processedAt: null,
      }),
    ])
    expect(await db.select().from(purchases)).toEqual([
      expect.objectContaining({ id: purchase.id, status: 'pending' }),
    ])
    expect(await db.select().from(creditGrants)).toEqual([])
  })

  it('5 回目の失敗のとき イベントを「隔離」にして「隔離した」を返し、以降の処理で取得しない', async () => {
    await createPendingPurchase()
    // すでに 4 回失敗しているイベント
    await db.insert(stripeEvents).values({
      ...checkoutCompleted('evt_test_1', '00000000-0000-4000-8000-0000000000ff'),
      attempts: 4,
    })

    expect(await processNext()).toBe('quarantined')

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ eventId: 'evt_test_1', status: 'quarantined', attempts: 5 }),
    ])
    // 隔離したイベントは取り直さない（直らない失敗でワーカーが同じイベントを処理し続けない）
    expect(await processNext()).toBe('empty')
  })

  // B がロック待ちに入ったら 'blocked' になる（SKIP LOCKED なら待たずに結果を返す）
  const resultOrBlocked = (b: Promise<string>) =>
    Promise.race([b, waitUntilAnyWaitingForLock(db, { timeoutMs: 1_000 }).then(() => 'blocked')])

  it('バリアで A がイベントを処理中（行ロック中）に B が処理したとき B はその行を待たずに飛ばし、次の未処理を処理する', async () => {
    const purchase = await createPendingPurchase()
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))
    await db.insert(stripeEvents).values({
      eventId: 'evt_test_2',
      type: 'customer.created',
      payload: { id: 'evt_test_2', type: 'customer.created' },
      status: 'pending',
    })
    const pause = { claimed: createBarrier(), release: createBarrier() }

    // A: 先に受信した evt_test_1 をロックしたまま止まる
    const a = processNext(pause)
    await pause.claimed.wait()
    // B: evt_test_1 を飛ばして evt_test_2 を処理する
    const b = processNext()
    try {
      expect(await resultOrBlocked(b)).toBe('processed')
      expect(
        (await db.select().from(stripeEvents)).map(({ eventId, status }) => ({ eventId, status })),
      ).toEqual(
        expect.arrayContaining([
          { eventId: 'evt_test_1', status: 'pending' },
          { eventId: 'evt_test_2', status: 'processed' },
        ]),
      )
    } finally {
      pause.release.open()
      await Promise.allSettled([a, b])
    }
    expect(await a).toBe('processed')
  })

  it('バリアで A がイベントを処理中（行ロック中）に B が処理したとき 他に未処理がなければ B は待たずに「処理なし」を返す', async () => {
    const purchase = await createPendingPurchase()
    await db.insert(stripeEvents).values(checkoutCompleted('evt_test_1', purchase.id))
    const pause = { claimed: createBarrier(), release: createBarrier() }

    const a = processNext(pause)
    await pause.claimed.wait()
    const b = processNext()
    try {
      expect(await resultOrBlocked(b)).toBe('empty')
    } finally {
      pause.release.open()
      await Promise.allSettled([a, b])
    }
    expect(await a).toBe('processed')
  })
})
