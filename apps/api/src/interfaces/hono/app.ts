import { RPCHandler } from '@orpc/server/fetch'
import { Hono } from 'hono'
import { logServerErrorInterceptor } from '@/interfaces/orpc/log-server-error'
import { router } from '@/interfaces/orpc/router'
import type { Bound, RpcContext } from '@/interfaces/orpc/setup'
import type { receiveStripeEvent } from '@/usecases/receive-stripe-event'

// アプリ全体の依存: oRPC の Initial Context と、素のルート（Stripe Webhook）が呼ぶユースケース
export type AppContext = RpcContext & {
  receiveStripeEvent: Bound<typeof receiveStripeEvent>
}

// HTTP の入口: Hono のアプリを組み立て、/api/* を oRPC に振り分ける（サーバーの起動は server.ts）
export const createHonoApp = ({ receiveStripeEvent, ...context }: AppContext) => {
  // clientInterceptors は procedure の実行だけを包む（interceptors だとリクエストの解析エラーまで拾い、4xx を 5xx と誤判定する）
  const rpcHandler = new RPCHandler(router, { clientInterceptors: [logServerErrorInterceptor] })
  const app = new Hono()

  // Stripe Webhook は oRPC を通さない素のルート（署名は raw body に対して計算されるため、パース前の本文が要る）
  app.post('/webhooks/stripe', async (c) => {
    const result = await receiveStripeEvent({
      rawBody: await c.req.text(),
      signature: c.req.header('stripe-signature') ?? null,
    })
    // 想定内のエラーは署名の不正だけ（クライアント起因なので 400。ログには出さない）
    if (!result.ok) return c.body(null, 400)
    return c.body(null, 200)
  })

  app.use('/api/*', async (c, next) => {
    const { matched, response } = await rpcHandler.handle(c.req.raw, {
      prefix: '/api',
      context: { ...context, headers: c.req.raw.headers },
    })
    if (matched) return c.newResponse(response.body, response)
    await next()
  })

  return app
}
