import { ok } from '@/domain/result'
import type { StripeEventInbox } from '@/usecases/ports/stripe-event-inbox'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'

type Deps = {
  tx: TransactionManager<{ stripeEvents: StripeEventInbox }>
}

// ワーカーの 1 回分: 未処理のイベントを 1 件取得して処理する。処理と「処理済み」への更新は同じ Tx で行う
// （途中で落ちたら両方とも戻り、次の回で取り直す）。
// processed: 1 件処理した / empty: 未処理のイベントがなかった
export const processNextStripeEvent = async (deps: Deps): Promise<'processed' | 'empty'> => {
  const result = await deps.tx.run(async ({ stripeEvents }) => {
    const event = await stripeEvents.findNextPendingForUpdate()
    if (event === null) return ok('empty' as const)
    // 処理対象の種類はまだない（使う種類を足すまで、どのイベントも処理済みにするだけ）
    await stripeEvents.markProcessed(event.id)
    return ok('processed' as const)
  })
  // 想定内のエラーはない（error は never）ので、この分岐には来ない
  if (!result.ok) throw new Error('受信箱の処理は Err を返さないはず', { cause: result.error })
  return result.value
}
