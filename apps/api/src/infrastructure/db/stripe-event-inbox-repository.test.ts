import { truncateAllTables } from '@test/helpers/database'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { stripeEvents } from '@/infrastructure/db/schema'
import { createStripeEventInboxRepository } from './stripe-event-inbox-repository'

describe('StripeEventInbox: 未処理の取得の実行計画', () => {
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

  it('未処理を取得するとき 「未処理」の部分インデックスを使う', async () => {
    await db.insert(stripeEvents).values([
      { eventId: 'evt_test_1', type: 'x', payload: {}, status: 'processed' },
      { eventId: 'evt_test_2', type: 'x', payload: {}, status: 'pending' },
    ])

    // 本物のリポジトリのクエリの実行計画を、auto_explain で取り出す（テストに SQL を書き写さない）
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL auto_explain.log_min_duration = 0`)
      await tx.execute(sql`SET LOCAL auto_explain.log_level = 'notice'`)
      // 行が少ないとシーケンシャルスキャンの方が安いので、インデックスが使える状態かだけを見る
      await tx.execute(sql`SET LOCAL enable_seqscan = off`)
      await createStripeEventInboxRepository(tx).findNextPendingForUpdateSkipLocked()
    })

    const plan = notices.find((notice) => notice.includes('stripe_events'))
    expect(plan).toContain('stripe_events_pending_idx')
  })
})

describe('StripeEventInbox: 失敗の記録と隔離', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('ほかのワーカーが処理済みにしたイベントの失敗を記録・隔離しようとしたとき 何も変えず、記録は null を返す', async () => {
    // 失敗した Tx のロールバックから失敗の記録までの間に、ほかのワーカーが同じイベントを処理し終えた
    const [event] = await db
      .insert(stripeEvents)
      .values({ eventId: 'evt_test_1', type: 'x', payload: {}, status: 'processed', attempts: 4 })
      .returning()
    if (!event) throw new Error('準備: stripe_events の INSERT が行を返しませんでした')
    const inbox = createStripeEventInboxRepository(db)

    expect(await inbox.recordFailure({ id: event.id, error: 'Error: 一時的な障害' })).toBeNull()
    await inbox.quarantine(event.id)

    expect(await db.select().from(stripeEvents)).toEqual([
      expect.objectContaining({ status: 'processed', attempts: 4, lastError: null }),
    ])
  })
})
