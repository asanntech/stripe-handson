import { setTimeout } from 'node:timers/promises'
import { requireEnv } from './config'
import { createDb } from './infrastructure/db/client'
import { createCreditBalanceRepository } from './infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from './infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from './infrastructure/db/credit-ledger-repository'
import { createPurchaseRepository } from './infrastructure/db/purchase-repository'
import { createStripeEventInboxRepository } from './infrastructure/db/stripe-event-inbox-repository'
import { createTransactionManager } from './infrastructure/db/transaction-manager'
import { createStripe } from './infrastructure/payment/setup'
import { StripeWebhookVerifier } from './infrastructure/payment/stripe-webhook'
import { logServerError } from './interfaces/log-server-error'
import { drainStripeEvents } from './usecases/drain-stripe-events'

// Webhook 受信箱のワーカーのエントリーポイント兼コンポジションルート（API サーバーとは別プロセス。plan.md「Webhook 受信箱」）。
// 複数起動しても、未処理の取得の SKIP LOCKED で同じイベントを二重に処理しない
const POLL_INTERVAL_MS = 1_000

const db = createDb({ connectionString: requireEnv('DATABASE_URL') })
const stripeWebhook = new StripeWebhookVerifier(
  createStripe({ secretKey: requireEnv('STRIPE_SECRET_KEY') }),
  { secret: requireEnv('STRIPE_WEBHOOK_SECRET') },
)
const deps = {
  stripeWebhook,
  tx: createTransactionManager(db, (t) => ({
    stripeEvents: createStripeEventInboxRepository(t),
    purchases: createPurchaseRepository(t),
    creditBalances: createCreditBalanceRepository(t),
    creditGrants: createCreditGrantRepository(t),
    creditLedger: createCreditLedgerRepository(t),
  })),
}

// Ctrl+C・停止のシグナルで、処理中の 1 件を終えてから止まる
const shutdown = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown.abort())
}

console.log(`Stripe event worker started (poll every ${POLL_INTERVAL_MS}ms)`)
while (!shutdown.signal.aborted) {
  // 想定外の例外（DB の一時的な接続断など）でワーカーを落とさず、ログに出して次の回に再開する。
  // イベントごとの失敗は受信箱に記録されるので、ここに来るのは取得や失敗の記録そのものが失敗したときだけ
  try {
    const { processed, quarantined } = await drainStripeEvents(deps, { signal: shutdown.signal })
    if (processed > 0) console.log(`processed ${processed} stripe event(s)`)
    // 隔離は人が原因を調べるまで処理が止まる状態なので、気づけるようにログに出す（原因は stripe_events.last_error）
    if (quarantined > 0) {
      logServerError(
        new Error(
          `${quarantined} 件の Stripe イベントを隔離しました（stripe_events.status = 'quarantined'）`,
        ),
        ['worker', 'stripe-events'],
      )
    }
  } catch (error) {
    logServerError(error, ['worker', 'stripe-events'])
  }
  await setTimeout(POLL_INTERVAL_MS, undefined, { signal: shutdown.signal }).catch(() => {})
}
await db.$client.end()
