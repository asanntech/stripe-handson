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
