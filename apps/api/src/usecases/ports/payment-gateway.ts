import type { Result } from '@/domain/result'

// 決済（Stripe）のポート。ユースケースはこのインターフェースだけに依存する
export type CheckoutSessionRequest = {
  // Stripe 側の Idempotency-Key（購入 ID を渡す。同じ購入の再試行で 2 つ目のセッションを作らない）
  idempotencyKey: string
  // セッションがどの購入のものか（Webhook で購入を引けるよう、セッションに記録する。冪等キーと今は同じ値だが意味が違う）
  purchaseId: string
  credits: number
  amountJpy: number
}

// Stripe の Checkout Session（url はユーザーを決済ページへ送る先）
export type CheckoutSession = { id: string; url: string }

// checkout_unavailable: タイムアウトなどで Checkout Session の作成結果を受け取れなかった（Stripe 側では作成済みのこともある）
export type PaymentGatewayError = { type: 'checkout_unavailable'; cause: unknown }

export interface PaymentGateway {
  createCheckoutSession(
    request: CheckoutSessionRequest,
  ): Promise<Result<CheckoutSession, PaymentGatewayError>>
}
