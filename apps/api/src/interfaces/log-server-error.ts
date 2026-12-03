import { ORPCError } from '@orpc/server'

// 5xx（サーバー側の障害）と想定外の例外だけを、procedure 名（素のルートはルート名）付きでサーバー側のログに出す。
// oRPC の procedure（orpc/log-server-error.ts のインターセプター）と Hono の素のルート（hono/app.ts）の両方から呼ぶ。4xx はクライアント起因なので出さない。
// logger を導入するときは、ここだけを差し替える（.claude/rules/error-logging.md）
export const logServerError = (error: unknown, path: readonly string[]) => {
  const status = error instanceof ORPCError ? error.status : 500
  if (status >= 500) console.error(`[${path.join('.')}]`, error)
}
