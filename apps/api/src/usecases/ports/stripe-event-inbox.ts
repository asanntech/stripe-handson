import type { ReceivedStripeEvent } from './stripe-webhook'

// Webhook の受信箱。想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface StripeEventInbox {
  // 「未処理」で保存する
  save(event: ReceivedStripeEvent): Promise<void>
}
