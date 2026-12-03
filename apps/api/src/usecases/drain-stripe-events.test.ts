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
  const drain = () =>
    drainStripeEvents({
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

    expect(await drain()).toEqual({ processed: 3 })

    expect((await db.select().from(stripeEvents)).map(({ status }) => status)).toEqual([
      'processed',
      'processed',
      'processed',
    ])
  })
})
