import { createBarrier } from '@test/helpers/barrier'
import { truncateAllTables } from '@test/helpers/database'
import { waitUntilWaitingForLock } from '@test/helpers/lock'
import { createPaidPurchase } from '@test/helpers/purchase'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb, type DbTransaction } from '@/infrastructure/db/client'
import { getPgErrorCode, PG_ERROR_CODE } from '@/infrastructure/db/pg-error'
import { creditGrants, users } from '@/infrastructure/db/schema'

// 付与行を直接ロックしたときのデッドロックの実験（本番は残高行を起点にロックするので、付与行を直接ロックしない）
describe('付与行の直接ロックとデッドロック', () => {
  // Tx A・Tx B・ロック待ちの観測用で 3 接続使う
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL'), max: 3 })

  const lockGrant = (tx: DbTransaction, grantId: string) =>
    tx.select().from(creditGrants).where(eq(creditGrants.id, grantId)).for('update')

  const backendPid = async (tx: DbTransaction) => {
    const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
    const pid = rows[0]?.pid
    if (pid === undefined) throw new Error('準備: pg_backend_pid() が取得できませんでした')
    return pid
  }

  // 同じユーザーの付与を 2 つ（無償・購入）作る
  const createTwoGrants = async () => {
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [x, y] = await db
      .insert(creditGrants)
      .values([
        {
          userId: user.id,
          source: 'monthly_free',
          amount: 100,
          remaining: 100,
          grantMonth: '2026-11-01',
          expiresAt: new Date('2026-11-30T15:00:00Z'),
        },
        {
          userId: user.id,
          source: 'purchase',
          purchaseId: await createPaidPurchase(db, user.id),
          amount: 500,
          remaining: 500,
          grantMonth: null,
          expiresAt: null,
        },
      ])
      .returning()
    if (!x || !y) throw new Error('準備: credit_grants の INSERT が行を返しませんでした')
    return { x: x.id, y: y.id }
  }

  beforeEach(async () => {
    await truncateAllTables(db)
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('バリアで A が付与 X→Y、B が付与 Y→X の順に FOR UPDATE したとき 片方がデッドロック（40P01）で中断され もう片方はコミットできる', async () => {
    const { x, y } = await createTwoGrants()
    const aLockedX = createBarrier()
    const bLockedY = createBarrier()
    const aPid = Promise.withResolvers<number>()

    // A: X をロック → B が Y をロックするのを待つ → Y を待つ（B が中断されたら取れる）
    const txA = db.transaction(async (tx) => {
      aPid.resolve(await backendPid(tx))
      await lockGrant(tx, x)
      aLockedX.open()
      await bLockedY.wait()
      await lockGrant(tx, y)
    })
    // B: Y をロック → A が Y を待ち始めたのを確かめてから X を要求し、待ちの輪を閉じる。
    // デッドロックの検出は、deadlock_timeout だけ待った側が行う。B だけ短くして、中断されるのを B に固定する
    const txB = (async () => {
      await aLockedX.wait()
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL deadlock_timeout = '100ms'`)
          await lockGrant(tx, y)
          bLockedY.open()
          await waitUntilWaitingForLock(db, await aPid.promise)
          await lockGrant(tx, x)
        })
        return undefined
      } catch (error) {
        return error
      }
    })()
    const [resultA, errorB] = await Promise.allSettled([txA, txB])

    expect(resultA.status).toBe('fulfilled')
    expect(errorB.status === 'fulfilled' && getPgErrorCode(errorB.value)).toBe(
      PG_ERROR_CODE.deadlockDetected,
    )
  })

  it('両方が付与を同じ順（id 順）に FOR UPDATE したとき デッドロックせず 後続は先行のコミットを待ってから進む', async () => {
    const { x, y } = await createTwoGrants()
    // ロックの順序を統一する: どちらの Tx も id の昇順にロックする
    const [first, second] = [x, y].sort()
    if (!first || !second) throw new Error('準備: 付与の id が 2 つそろっていません')
    const aLockedFirst = createBarrier()
    const bPid = Promise.withResolvers<number>()
    const events: string[] = []

    // A: 1 つ目をロック → B が 1 つ目で待ち始めたのを確かめてから 2 つ目をロックしてコミットする
    const txA = db.transaction(async (tx) => {
      await lockGrant(tx, first)
      aLockedFirst.open()
      await waitUntilWaitingForLock(db, await bPid.promise)
      await lockGrant(tx, second)
      events.push('A: commit')
    })
    // B: 1 つ目で A のコミットまで待たされる。2 つ目を持ったまま待つことはないので、待ちの輪ができない
    const txB = (async () => {
      await aLockedFirst.wait()
      await db.transaction(async (tx) => {
        bPid.resolve(await backendPid(tx))
        await lockGrant(tx, first)
        await lockGrant(tx, second)
        events.push('B: locked both')
      })
    })()
    await Promise.all([txA, txB])

    expect(events).toEqual(['A: commit', 'B: locked both'])
  })
})
