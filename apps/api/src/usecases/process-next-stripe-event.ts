import { ok } from '@/domain/result'
import type { PurchaseRepository } from '@/usecases/ports/purchase-repository'
import type { StripeEventInbox } from '@/usecases/ports/stripe-event-inbox'
import type { StripeWebhook } from '@/usecases/ports/stripe-webhook'
import type { TransactionManager } from '@/usecases/ports/transaction-manager'
import { grantPurchasedCredits, type PurchaseGrantRepositories } from './grant-purchased-credits'
import { refundPurchasedCredits } from './refund-purchased-credits'

// 処理の失敗がこの回数に達したイベントは隔離する（直らない失敗で、同じイベントを処理し続けない）
const MAX_STRIPE_EVENT_ATTEMPTS = 5

type Deps = {
  stripeWebhook: StripeWebhook
  tx: TransactionManager<
    { stripeEvents: StripeEventInbox; purchases: PurchaseRepository } & PurchaseGrantRepositories
  >
}

// ワーカーの 1 回分: 未処理のイベントを 1 件取得して処理する。処理と「処理済み」への更新は同じ Tx で行う
// （途中で落ちたら両方とも戻り、次の回で取り直す）。
// processed: 1 件処理した / empty: 未処理のイベントがなかった /
// failed: 処理に失敗した（試行回数を記録して未処理のまま残した）/
// quarantined: 処理に失敗し、試行回数が上限に達したので隔離した（人が原因を調べるまで処理が止まるので、入口でログに出す）
export const processNextStripeEvent = async (
  deps: Deps,
): Promise<'processed' | 'empty' | 'failed' | 'quarantined'> => {
  // 失敗したときに記録する対象。処理の Tx はロールバックされるので、取得したイベントの ID を外に持ち出しておく
  let claimedId: string | null = null
  try {
    return await processInTransaction(deps, (id) => {
      claimedId = id
    })
  } catch (error) {
    if (claimedId === null) throw error
    // 処理の Tx はロールバック済みなので、失敗の記録は別の Tx で行う（同じ Tx だと記録も一緒に消える）
    // コールバックの中の代入は TypeScript の絞り込みに反映されないため、型を付けた定数に移す
    const id: string = claimedId
    const result = await deps.tx.run(async ({ stripeEvents }) => {
      const failure = await stripeEvents.recordFailure({ id, error: String(error) })
      // null なら、ほかのワーカーが処理し終えていたので何もしない
      if (failure !== null && failure.attempts >= MAX_STRIPE_EVENT_ATTEMPTS) {
        await stripeEvents.quarantine(id)
        return ok('quarantined' as const)
      }
      return ok('failed' as const)
    })
    if (!result.ok) throw new Error('失敗の記録は Err を返さないはず', { cause: result.error })
    return result.value
  }
}

const processInTransaction = async (
  deps: Deps,
  onClaimed: (id: string) => void,
): Promise<'processed' | 'empty'> => {
  const result = await deps.tx.run(async ({ stripeEvents, purchases, ...grantRepos }) => {
    const event = await stripeEvents.findNextPendingForUpdateSkipLocked()
    if (event === null) return ok('empty' as const)
    onClaimed(event.id)
    const paymentEvent = deps.stripeWebhook.toPaymentEvent(event)
    switch (paymentEvent.type) {
      case 'checkout_completed': {
        const { purchaseId, paymentIntentId } = paymentEvent
        const paid = await purchases.markPaid({ purchaseId, paymentIntentId })
        // null なら支払済みで付与も済んでいるので、二重に付与しない
        if (paid !== null) await grantPurchasedCredits(grantRepos, { ...paid, purchaseId })
        break
      }
      case 'charge_refunded': {
        const refunded = await purchases.markRefunded(paymentEvent.paymentIntentId)
        // null なら返金済みで取り消しも済んでいるので、二重に取り消さない
        if (refunded !== null) {
          await refundPurchasedCredits(grantRepos, { ...refunded, at: new Date() })
        }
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
