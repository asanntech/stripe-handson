import type { Result } from '@/domain/result'

// 署名を検証した Stripe のイベント。payload はイベント本体（受信箱にそのまま保存する）
export type ReceivedStripeEvent = {
  eventId: string
  type: string
  payload: unknown
}

// invalid_signature: 署名ヘッダーがない・署名が合わない（Stripe 以外からのリクエストや改ざん）
export type InvalidSignatureError = { type: 'invalid_signature' }

// Stripe Webhook のポート。ユースケースはこのインターフェースだけに依存する
export interface StripeWebhook {
  verify(request: {
    rawBody: string
    signature: string | null
  }): Result<ReceivedStripeEvent, InvalidSignatureError>
}
