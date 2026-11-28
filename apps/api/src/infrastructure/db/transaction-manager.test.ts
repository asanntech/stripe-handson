import { truncateAllTables } from '@test/helpers/database'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { err, ok } from '@/domain/result'
import { createDb } from '@/infrastructure/db/client'
import { createConversationRepository } from '@/infrastructure/db/conversation-repository'
import { conversations, users } from '@/infrastructure/db/schema'
import { createTransactionManager } from './transaction-manager'

describe('TransactionManager', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })
  // Tx に紐づけるリポジトリは呼び出し側が決める（ここでは書き込みの確認に会話のリポジトリを使う）
  const tx = createTransactionManager(db, (t) => ({
    conversations: createConversationRepository(t),
  }))

  const createUser = async () => {
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    return user.id
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('コールバックが Ok を返したとき 書き込みがコミットされて Ok が返る', async () => {
    const userId = await createUser()

    const result = await tx.run(async (repos) => ok(await repos.conversations.create(userId)))

    expect(result).toEqual({ ok: true, value: { id: expect.any(String) } })
    expect(await db.select().from(conversations)).toHaveLength(1)
  })

  it('コールバックが Err を返したとき 途中までの書き込みがロールバックされて Err が返る', async () => {
    const userId = await createUser()

    const result = await tx.run(async (repos) => {
      await repos.conversations.create(userId)
      return err({ type: 'something_failed' })
    })

    expect(result).toEqual({ ok: false, error: { type: 'something_failed' } })
    expect(await db.select().from(conversations)).toEqual([])
  })

  it('コールバックが例外を投げたとき 途中までの書き込みがロールバックされて例外がそのまま投げられる', async () => {
    const userId = await createUser()
    const cause = new Error('想定外のエラー')

    const running = tx.run(async (repos) => {
      await repos.conversations.create(userId)
      throw cause
    })

    await expect(running).rejects.toBe(cause)
    expect(await db.select().from(conversations)).toEqual([])
  })
})
