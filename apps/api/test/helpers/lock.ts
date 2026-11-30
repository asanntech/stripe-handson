import { setTimeout } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import type { Db } from '@/infrastructure/db/client'

type Options = { timeoutMs?: number; intervalMs?: number }

// 指定したバックエンド（pid）がロック待ち（pg_stat_activity.wait_event_type = 'Lock'）に入るまで待つ。
// バリアは「自分のコードがここまで来た」ことしか伝えられないため、
// DB 側でブロックされたことは別の接続（observer）から観測する。
// 対象の pid は、ブロックされる Tx の中で `SELECT pg_backend_pid()` して取得しておく。
export const waitUntilWaitingForLock = async (
  observer: Db,
  pid: number,
  { timeoutMs = 5_000, intervalMs = 10 }: Options = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const { rowCount } = await observer.execute(
      sql`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid} AND wait_event_type = 'Lock'`,
    )
    if (rowCount === 1) return
    await setTimeout(intervalMs)
  }
  throw new Error(`pid ${pid} がロック待ちに入らないまま ${timeoutMs}ms 経過しました`)
}

// テスト用 DB の中で、自分以外のいずれかの接続がロック待ちに入るまで待つ。
// ユースケースの中で走る Tx のように、ブロックされる側の pid をテストから取得できないときに使う
// （テストファイルは並列に実行しないので、待っているのは対象の Tx だけ）
export const waitUntilAnyWaitingForLock = async (
  observer: Db,
  { timeoutMs = 5_000, intervalMs = 10 }: Options = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const { rowCount } = await observer.execute(
      sql`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
    )
    if (rowCount !== null && rowCount > 0) return
    await setTimeout(intervalMs)
  }
  throw new Error(`ロック待ちに入る接続がないまま ${timeoutMs}ms 経過しました`)
}
