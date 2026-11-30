import type { Result } from '@/domain/result'

// ユースケースが Tx の境界を持つためのポート（plan.md「アーキテクチャ方針」）。
// R は Tx の中で使うリポジトリの組。ユースケースごとに、自分が使うものだけを型で宣言する
// （例: TransactionManager<{ messages: MessageRepository }>）。
// コールバックが Ok を返したらコミット、Err を返したら途中までの書き込みをロールバックして Err を返す。
// 想定外の例外はロールバックしてそのまま投げる
export interface TransactionManager<R> {
  run<T, E>(fn: (repos: R) => Promise<Result<T, E>>): Promise<Result<T, E>>
}
