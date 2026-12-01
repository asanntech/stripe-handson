import type { Db } from '@/infrastructure/db/client'
import { createConversationRepository } from '@/infrastructure/db/conversation-repository'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { createDatabaseHealthCheck } from '@/infrastructure/db/health-check'
import { createMessageRepository } from '@/infrastructure/db/message-repository'
import { createModelPriceRepository } from '@/infrastructure/db/model-price-repository'
import { createPurchaseRepository } from '@/infrastructure/db/purchase-repository'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { createUserRepository } from '@/infrastructure/db/user-repository'
import { FakeLlmClient } from '@/infrastructure/llm/fake-llm-client'
import { FakePaymentGateway } from '@/infrastructure/payment/fake-payment-gateway'
import type { RpcContext } from '@/interfaces/orpc/setup'
import { authenticate } from '@/usecases/authenticate'
import { createConversation } from '@/usecases/create-conversation'
import { getBalance } from '@/usecases/get-balance'
import type { LlmClient } from '@/usecases/ports/llm-client'
import type { PaymentGateway } from '@/usecases/ports/payment-gateway'
import { purchaseCredits } from '@/usecases/purchase-credits'
import { sendMessage } from '@/usecases/send-message'

// テスト用の oRPC Initial Context の組み立て（本番は server.ts）。RpcContext の項目は必須なので、依存を足すと両方が型エラーで知らせる
// llm を省略したときは、1 トークンだけ返す Fake を使う（LLM を使わないテスト向け）。paymentGateway を省略したときは、常に成功する Fake を使う
export const createTestRpcContext = ({
  db,
  llm = new FakeLlmClient(() => ({ inputTokens: 1, outputTokens: 1 })),
  paymentGateway = new FakePaymentGateway(),
}: {
  db: Db
  llm?: LlmClient
  paymentGateway?: PaymentGateway
}): RpcContext => {
  const users = createUserRepository(db)
  const conversations = createConversationRepository(db)
  const messages = createMessageRepository(db)
  const modelPrices = createModelPriceRepository(db)
  const purchases = createPurchaseRepository(db)
  return {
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
  }
}
