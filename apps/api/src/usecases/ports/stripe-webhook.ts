import type { Result } from '@/domain/result'

// 署名を検証した Stripe のイベント。payload はイベント本体（受信箱にそのまま保存する）
export type ReceivedStripeEvent = {
  eventId: string
  type: string
  payload: unknown
}

// invalid_signature: 署名ヘッダーがない・署名が合わない（Stripe 以外からのリクエストや改ざん）
export type InvalidSignatureError = { type: 'invalid_signature' }

// 受信箱のイベントを、業務処理で扱う形に読み替えたもの（Stripe のイベントの形は infrastructure だけが知る）。
// checkout_completed: Checkout の決済が完了した（purchaseId はセッション作成時に client_reference_id に記録した購入 ID。
// paymentIntentId は支払いの ID で、返金のイベントから購入を引くために購入へ保存する）/
// charge_refunded: 支払いが全額返金された（ダッシュボードでの返金。paymentIntentId で購入を引く）/
// ignored: 処理対象外の種類
export type PaymentEvent =
  | { type: 'checkout_completed'; purchaseId: string; paymentIntentId: string }
  | { type: 'charge_refunded'; paymentIntentId: string }
  | { type: 'ignored' }

// Stripe Webhook のポート。ユースケースはこのインターフェースだけに依存する
export interface StripeWebhook {
  verify(request: {
    rawBody: string
    signature: string | null
  }): Result<ReceivedStripeEvent, InvalidSignatureError>
  // 署名を検証済みのイベント（受信箱に保存したもの）を読み替える
  toPaymentEvent(event: { type: string; payload: unknown }): PaymentEvent
}
