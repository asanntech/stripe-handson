import { processNextStripeEvent } from './process-next-stripe-event'

type Deps = Parameters<typeof processNextStripeEvent>[0]

// ワーカーの 1 回の実行: 未処理のイベントを 1 件ずつ処理し、なくなったら止まる。処理した件数と隔離した件数を返す。
// 失敗したときもその回は止める（失敗したイベントは未処理のまま一番古いので、続けると同じイベントを間を置かずに取り直してしまう。
// 次の実行まで待つことが、リトライの間隔になる）
// signal を中止したら、処理中の 1 件を終えたところで止まる（停止のシグナルで、未処理が多くても待たせない）
export const drainStripeEvents = async (
  deps: Deps,
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ processed: number; quarantined: number }> => {
  let processed = 0
  while (!signal?.aborted) {
    const result = await processNextStripeEvent(deps)
    if (result !== 'processed') {
      // 隔離したイベントは人が見るまで処理が止まるので、件数を返して入口（ワーカー）でログに出させる
      return { processed, quarantined: result === 'quarantined' ? 1 : 0 }
    }
    processed++
  }
  return { processed, quarantined: 0 }
}
