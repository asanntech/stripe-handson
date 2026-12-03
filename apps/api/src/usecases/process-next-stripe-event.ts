import { ok } from '@/domain/result'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'
import type { StripeEventInbox } from '@/usecases/ports/stripe-event-inbox'
import type { StripeWebhook } from '@/usecases/ports/stripe-webhook'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { grantPurchasedCredits, type PurchaseGrantRepositories } from './grant-purchased-credits'

type Deps = {
  stripeWebhook: StripeWebhook
  tx: TransactionManager<
    { stripeEvents: StripeEventInbox; purchases: PurchaseRepository } & PurchaseGrantRepositories
  >
}

// ワーカーの 1 回分: 未処理のイベントを 1 件取得して処理する。処理と「処理済み」への更新は同じ Tx で行う
// （途中で落ちたら両方とも戻り、次の回で取り直す）。
// processed: 1 件処理した / empty: 未処理のイベントがなかった
export const processNextStripeEvent = async (deps: Deps): Promise<'processed' | 'empty'> => {
  const result = await deps.tx.run(async ({ stripeEvents, purchases, ...grantRepos }) => {
    const event = await stripeEvents.findNextPendingForUpdate()
    if (event === null) return ok('empty' as const)
    const paymentEvent = deps.stripeWebhook.toPaymentEvent(event)
    switch (paymentEvent.type) {
      case 'checkout_completed': {
        const { purchaseId } = paymentEvent
        const paid = await purchases.markPaid(purchaseId)
        // null なら支払済みで付与も済んでいるので、二重に付与しない
        if (paid !== null) await grantPurchasedCredits(grantRepos, { ...paid, purchaseId })
        break
      }
      // 処理対象外の種類は、何もせず処理済みにする（未処理のまま残すと、毎回取り直してしまう）
      case 'ignored':
        break
      default:
        paymentEvent satisfies never
    }
    await stripeEvents.markProcessed(event.id)
    return ok('processed' as const)
  })
  // 想定内のエラーはない（error は never）ので、この分岐には来ない
  if (!result.ok) throw new Error('受信箱の処理は Err を返さないはず', { cause: result.error })
  return result.value
}
