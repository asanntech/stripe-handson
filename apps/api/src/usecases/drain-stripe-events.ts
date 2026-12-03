import { processNextStripeEvent } from './process-next-stripe-event'

type Deps = Parameters<typeof processNextStripeEvent>[0]

// ワーカーの 1 回の実行: 未処理のイベントを 1 件ずつ処理し、なくなったら止まる。
// 失敗したときもその回は止める（失敗したイベントは未処理のまま一番古いので、続けると同じイベントを間を置かずに取り直してしまう。
// 次の実行まで待つことが、リトライの間隔になる）
// signal を中止したら、処理中の 1 件を終えたところで止まる（停止のシグナルで、未処理が多くても待たせない）
export const drainStripeEvents = async (
  deps: Deps,
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ processed: number }> => {
  let processed = 0
  while (!signal?.aborted && (await processNextStripeEvent(deps)) === 'processed') processed++
  return { processed }
}
