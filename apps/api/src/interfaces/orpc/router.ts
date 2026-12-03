import { ORPCError } from '@orpc/server'
import { z } from 'zod'
import { authedOrpc, orpc } from './setup'

const idempotencyKeySchema = z.uuid()

export const router = orpc.router({
  health: {
    check: orpc.health.check.handler(async ({ context, errors }) => {
      const result = await context.checkDatabase()
      // ドメイン / インフラのエラーは、ここで contract に定義した型付きエラーへ変換する
      // 原因は cause に持たせるだけ。ログは logServerErrorInterceptor（orpc/log-server-error.ts）が logServerError で出す（クライアントには返らない）
      if (!result.ok) throw errors.SERVICE_UNAVAILABLE({ cause: result.error })
      return { status: 'ok', database: 'ok' }
    }),
  },
  conversations: {
    create: authedOrpc.conversations.create.handler(({ context }) =>
      context.createConversation({ userId: context.userId }),
    ),
  },
  balance: {
    get: authedOrpc.balance.get.handler(({ context }) =>
      context.getBalance({ userId: context.userId }),
    ),
  },
  purchases: {
    create: authedOrpc.purchases.create.handler(async ({ input, context, errors }) => {
      // 冪等キーはヘッダーで受け取る（input ではなく HTTP の慣習に合わせる）。購入行の列が uuid なので形式もここで確かめる
      const idempotencyKey = idempotencyKeySchema.safeParse(context.headers.get('idempotency-key'))
      if (!idempotencyKey.success) throw errors.INVALID_IDEMPOTENCY_KEY()
      const result = await context.purchaseCredits({
        ...input,
        userId: context.userId,
        idempotencyKey: idempotencyKey.data,
      })
      if (result.ok) return result.value
      // ユースケースのエラーを contract のエラーへ変換する（変換し忘れると default の satisfies never が typecheck で止める）
      const { error } = result
      switch (error.type) {
        case 'idempotency_key_mismatch':
          throw errors.IDEMPOTENCY_KEY_MISMATCH()
        case 'checkout_unavailable':
          throw errors.CHECKOUT_UNAVAILABLE({ cause: error })
        default:
          throw new Error(`未対応のエラー: ${JSON.stringify(error satisfies never)}`)
      }
    }),
  },
  messages: {
    send: authedOrpc.messages.send.handler(async function* ({ input, context, errors }) {
      const events = context.sendMessage({ ...input, userId: context.userId })
      for await (const event of events) {
        if (event.type !== 'error') {
          yield event
          continue
        }
        // ユースケースのエラーを contract のエラーへ変換する表。全種類を列挙し、
        // 新しいエラーを足して変換し忘れると default の satisfies never が typecheck で止める
        const { error } = event
        switch (error.type) {
          case 'conversation_not_found':
            throw errors.CONVERSATION_NOT_FOUND()
          case 'message_in_progress':
            throw errors.MESSAGE_IN_PROGRESS()
          case 'llm_unavailable':
            throw errors.LLM_UNAVAILABLE({ cause: error })
          case 'insufficient_credits':
            throw errors.INSUFFICIENT_CREDITS()
          case 'duplicate_reply':
          case 'model_price_not_found':
            throw new ORPCError('INTERNAL_SERVER_ERROR', { cause: error })
          default:
            throw new Error(`未対応のエラー: ${JSON.stringify(error satisfies never)}`)
        }
      }
    }),
  },
})
