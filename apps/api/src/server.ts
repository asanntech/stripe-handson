import { serve } from '@hono/node-server'
import { requireEnv } from './config'
import { createDb } from './infrastructure/db/client'
import { createConversationRepository } from './infrastructure/db/conversation-repository'
import { createCreditBalanceRepository } from './infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from './infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from './infrastructure/db/credit-ledger-repository'
import { createDatabaseHealthCheck } from './infrastructure/db/health-check'
import { createMessageRepository } from './infrastructure/db/message-repository'
import { createModelPriceRepository } from './infrastructure/db/model-price-repository'
import { createPurchaseRepository } from './infrastructure/db/purchase-repository'
import { createStripeEventInboxRepository } from './infrastructure/db/stripe-event-inbox-repository'
import { createTransactionManager } from './infrastructure/db/transaction-manager'
import { createUserRepository } from './infrastructure/db/user-repository'
import { FakeLlmClient } from './infrastructure/llm/fake-llm-client'
import { createStripe } from './infrastructure/payment/setup'
import { StripePaymentGateway } from './infrastructure/payment/stripe-payment-gateway'
import { StripeWebhookVerifier } from './infrastructure/payment/stripe-webhook'
import { createHonoApp } from './interfaces/hono/app'
import { authenticate } from './usecases/authenticate'
import { createConversation } from './usecases/create-conversation'
import { getBalance } from './usecases/get-balance'
import { purchaseCredits } from './usecases/purchase-credits'
import { receiveStripeEvent } from './usecases/receive-stripe-event'
import { sendMessage } from './usecases/send-message'

// コンポジションルート: 依存を組み立ててサーバーを起動するだけ（ロジックは置かない）
const db = createDb({ connectionString: requireEnv('DATABASE_URL') })
const users = createUserRepository(db)
const conversations = createConversationRepository(db)
const messages = createMessageRepository(db)
const modelPrices = createModelPriceRepository(db)
const purchases = createPurchaseRepository(db)
const stripeEvents = createStripeEventInboxRepository(db)
// 実 LLM には接続しない（plan.md）。開発時はストリーミングが目で追える速さで 30 トークン返す
const llm = new FakeLlmClient(() => ({ inputTokens: 10, outputTokens: 30, chunkDelayMs: 50 }))
// Stripe はテストモードのキーで実 API に接続する（決済後の戻り先はフロントエンドの画面）
const stripe = createStripe({ secretKey: requireEnv('STRIPE_SECRET_KEY') })
const paymentGateway = new StripePaymentGateway(stripe, {
  successUrl: requireEnv('CHECKOUT_SUCCESS_URL'),
  cancelUrl: requireEnv('CHECKOUT_CANCEL_URL'),
})
// Webhook の署名は、Stripe の Webhook エンドポイント（または stripe listen）のシークレットで検証する
const stripeWebhook = new StripeWebhookVerifier(stripe, {
  secret: requireEnv('STRIPE_WEBHOOK_SECRET'),
})

// ユースケースごとに、使うリポジトリだけを束ねて渡す（ここがユースケースの依存の一覧）
const app = createHonoApp({
  checkDatabase: createDatabaseHealthCheck(db),
  authenticate: (input) => authenticate({ users }, input),
  createConversation: (input) => createConversation({ conversations }, input),
  getBalance: (input) =>
    getBalance(
      {
        tx: createTransactionManager(db, (t) => ({
          creditBalances: createCreditBalanceRepository(t),
          creditGrants: createCreditGrantRepository(t),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      input,
    ),
  sendMessage: (input) =>
    sendMessage(
      {
        conversations,
        messages,
        modelPrices,
        llm,
        tx: createTransactionManager(db, (t) => ({
          messages: createMessageRepository(t),
          creditBalances: createCreditBalanceRepository(t),
          creditGrants: createCreditGrantRepository(t),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      input,
    ),
  purchaseCredits: (input) => purchaseCredits({ purchases, paymentGateway }, input),
  receiveStripeEvent: (input) => receiveStripeEvent({ stripeWebhook, stripeEvents }, input),
})
const port = Number(process.env.PORT ?? 3000)

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`API listening on http://localhost:${info.port}`)
})
