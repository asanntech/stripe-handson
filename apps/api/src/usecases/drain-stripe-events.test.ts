import { truncateAllTables } from '@test/helpers/database'
import Stripe from 'stripe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { createPurchaseRepository } from '@/infrastructure/db/purchase-repository'
import { stripeEvents } from '@/infrastructure/db/schema'
import { createStripeEventInboxRepository } from '@/infrastructure/db/stripe-event-inbox-repository'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { StripeWebhookVerifier } from '@/infrastructure/payment/stripe-webhook'
import { drainStripeEvents } from './drain-stripe-events'

describe('受信箱の未処理をまとめて処理する（drainStripeEvents）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  // onProcess を渡すと、イベントを 1 件処理するたびに（Tx の中で）呼ぶ（停止のシグナルのテスト用）
  const drain = (options: { signal?: AbortSignal; onProcess?: () => void } = {}) => {
    const verifier = new StripeWebhookVerifier(new Stripe('sk_test_dummy'), {
      secret: 'whsec_test_secret',
    })
    const { onProcess } = options
    return drainStripeEvents(
      {
        stripeWebhook:
          onProcess === undefined
            ? verifier
            : {
                verify: (request) => verifier.verify(request),
                toPaymentEvent: (event) => {
                  onProcess()
                  return verifier.toPaymentEvent(event)
                },
              },
        tx: createTransactionManager(db, (t) => ({
          stripeEvents: createStripeEventInboxRepository(t),
          purchases: createPurchaseRepository(t),
          creditBalances: createCreditBalanceRepository(t),
          creditGrants: createCreditGrantRepository(t),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      options.signal === undefined ? {} : { signal: options.signal },
    )
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('未処理が複数あるとき 1 回の実行で全件を処理して止まり、処理した件数を返す', async () => {
    await db.insert(stripeEvents).values(
      ['evt_test_1', 'evt_test_2', 'evt_test_3'].map((eventId) => ({
        eventId,
        type: 'customer.created',
        payload: { id: eventId, type: 'customer.created' },
        status: 'pending' as const,
      })),
    )

    expect(await drain()).toEqual({ processed: 3, quarantined: 0 })

    expect((await db.select().from(stripeEvents)).map(({ status }) => status)).toEqual([
      'processed',
      'processed',
      'processed',
    ])
  })

  it('イベントの処理に失敗したとき その回の実行を止め、残りは次の実行で処理する', async () => {
    // 先に受信した方が、存在しない購入を指していて失敗する
    await db.insert(stripeEvents).values([
      {
        eventId: 'evt_test_1',
        type: 'checkout.session.completed',
        payload: {
          id: 'evt_test_1',
          type: 'checkout.session.completed',
          data: {
            object: {
              id: 'cs_test_1',
              client_reference_id: '00000000-0000-4000-8000-0000000000ff',
              payment_status: 'paid',
              payment_intent: 'pi_test_1',
            },
          },
        },
        status: 'pending',
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        eventId: 'evt_test_2',
        type: 'customer.created',
        payload: { id: 'evt_test_2', type: 'customer.created' },
        status: 'pending',
        createdAt: new Date('2026-12-01T00:00:01Z'),
      },
    ])

    // 失敗したイベントを間を置かずに取り直さない（続けると、一時的な障害でもすぐ上限に達して隔離される）
    expect(await drain()).toEqual({ processed: 0, quarantined: 0 })

    expect(
      (await db.select().from(stripeEvents)).map(({ eventId, status, attempts }) => ({
        eventId,
        status,
        attempts,
      })),
    ).toEqual(
      expect.arrayContaining([
        { eventId: 'evt_test_1', status: 'pending', attempts: 1 },
        { eventId: 'evt_test_2', status: 'pending', attempts: 0 },
      ]),
    )
  })

  it('停止のシグナルを受けたとき 処理中の 1 件を終えたら、残りがあっても止まる', async () => {
    await db.insert(stripeEvents).values(
      ['evt_test_1', 'evt_test_2', 'evt_test_3'].map((eventId, i) => ({
        eventId,
        type: 'customer.created',
        payload: { id: eventId, type: 'customer.created' },
        status: 'pending' as const,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)),
      })),
    )
    // 1 件目を処理している最中に、停止のシグナル（SIGTERM など）を受ける
    const shutdown = new AbortController()

    expect(await drain({ signal: shutdown.signal, onProcess: () => shutdown.abort() })).toEqual({
      processed: 1,
      quarantined: 0,
    })

    expect(
      (await db.select().from(stripeEvents)).map(({ eventId, status }) => ({ eventId, status })),
    ).toEqual(
      expect.arrayContaining([
        { eventId: 'evt_test_1', status: 'processed' },
        { eventId: 'evt_test_2', status: 'pending' },
        { eventId: 'evt_test_3', status: 'pending' },
      ]),
    )
  })

  it('失敗が上限に達してイベントを隔離したとき 隔離した件数を返す（ワーカーがログに出して気づけるようにする）', async () => {
    // すでに 4 回失敗している、存在しない購入を指すイベント
    await db.insert(stripeEvents).values({
      eventId: 'evt_test_1',
      type: 'checkout.session.completed',
      payload: {
        id: 'evt_test_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_1',
            client_reference_id: '00000000-0000-4000-8000-0000000000ff',
            payment_status: 'paid',
            payment_intent: 'pi_test_1',
          },
        },
      },
      status: 'pending',
      attempts: 4,
    })

    expect(await drain()).toEqual({ processed: 0, quarantined: 1 })
  })
})
