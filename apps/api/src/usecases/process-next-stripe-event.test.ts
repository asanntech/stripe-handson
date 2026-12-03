import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { stripeEvents } from '@/infrastructure/db/schema'
import { createStripeEventInboxRepository } from '@/infrastructure/db/stripe-event-inbox-repository'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { processNextStripeEvent } from './process-next-stripe-event'

describe('受信箱のイベントの処理（processNextStripeEvent）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡す（.claude/rules/testing.md）
  const processNext = () =>
    processNextStripeEvent({
      tx: createTransactionManager(db, (t) => ({
        stripeEvents: createStripeEventInboxRepository(t),
      })),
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
})
