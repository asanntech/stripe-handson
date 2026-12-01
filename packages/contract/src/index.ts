import { type ContractRouterClient, eventIterator, oc } from '@orpc/contract'
import { z } from 'zod'

// API の仕様（input / output / ルート）。サーバーはこれを implement し、クライアントはこれだけに依存する
export const contract = {
  health: {
    check: oc
      .errors({
        SERVICE_UNAVAILABLE: { status: 503, message: 'Database is unavailable' },
      })
      .output(
        z.object({
          status: z.literal('ok'),
          database: z.literal('ok'),
        }),
      ),
  },
  conversations: {
    create: oc.output(z.object({ conversationId: z.uuid() })),
  },
  balance: {
    // 残高（クレジット）。その月の分が未付与なら、付与してから返す
    get: oc.output(z.object({ balance: z.number().int() })),
  },
  purchases: {
    // クレジットのパックを購入する。Idempotency-Key ヘッダー（UUID）が必須で、同じキーの再送には同じ購入を返す。
    // 返す checkoutUrl（Stripe Checkout）へユーザーを送り、決済の完了は Webhook で受け取る
    create: oc
      .errors({
        INVALID_IDEMPOTENCY_KEY: {
          status: 400,
          message: 'The Idempotency-Key header is required and must be a UUID',
        },
        IDEMPOTENCY_KEY_MISMATCH: {
          status: 422,
          message: 'The Idempotency-Key was already used for a different purchase',
        },
        // 同じ Idempotency-Key で再送すれば、二重に作らずに続きから作り直す
        CHECKOUT_UNAVAILABLE: { status: 503, message: 'Could not create a checkout session' },
      })
      .input(z.object({ packId: z.enum(['small', 'large']) }))
      .output(z.object({ purchaseId: z.uuid(), checkoutUrl: z.url() })),
  },
  messages: {
    // 応答はイベントイテレータでストリームする（delta を 0 回以上 → 最後に done）
    send: oc
      .errors({
        CONVERSATION_NOT_FOUND: { status: 404, message: 'Conversation not found' },
        LLM_UNAVAILABLE: { status: 502, message: 'The LLM stream was interrupted' },
        MESSAGE_IN_PROGRESS: {
          status: 409,
          message: 'A message with the same clientMessageId is still being generated',
        },
        INSUFFICIENT_CREDITS: { status: 402, message: 'Not enough credits to send a message' },
      })
      .input(
        z.object({
          conversationId: z.uuid(),
          clientMessageId: z.uuid(),
          content: z.string().min(1),
        }),
      )
      .output(
        eventIterator(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('delta'), text: z.string() }),
            z.object({ type: z.literal('done'), messageId: z.uuid() }),
          ]),
        ),
      ),
  },
}

export type AppContract = typeof contract
export type AppClient = ContractRouterClient<AppContract>
