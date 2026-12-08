import Stripe from 'stripe'
import { err, ok, type Result } from '@/domain/result'
import type {
  InvalidSignatureError,
  PaymentEvent,
  ReceivedStripeEvent,
  StripeWebhook,
} from '@/usecases/ports/stripe-webhook'

// Stripe Webhook の署名を検証する（署名は raw body に対して計算されるため、パース前の文字列を渡す）
export class StripeWebhookVerifier implements StripeWebhook {
  constructor(
    private readonly stripe: Stripe,
    private readonly options: { secret: string },
  ) {}

  verify({
    rawBody,
    signature,
  }: {
    rawBody: string
    signature: string | null
  }): Result<ReceivedStripeEvent, InvalidSignatureError> {
    if (signature === null) return err({ type: 'invalid_signature' })
    try {
      const event = this.stripe.webhooks.constructEvent(rawBody, signature, this.options.secret)
      return ok({ eventId: event.id, type: event.type, payload: event })
    } catch (error) {
      // 署名が合わないのは Stripe 以外からのリクエストや改ざんで、想定内（400）。それ以外の例外はバグなので投げる
      if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
        return err({ type: 'invalid_signature' })
      }
      throw error
    }
  }
  // 署名を検証して保存したイベントなので、payload は種類に応じた Stripe のイベントの形をしている
  toPaymentEvent({ type, payload }: { type: string; payload: unknown }): PaymentEvent {
    switch (type) {
      case 'checkout.session.completed':
        return toCheckoutCompleted((payload as Stripe.CheckoutSessionCompletedEvent).data.object)
      case 'charge.refunded':
        return toChargeRefunded((payload as Stripe.ChargeRefundedEvent).data.object)
      default:
        return { type: 'ignored' }
    }
  }
}

const toCheckoutCompleted = (session: Stripe.Checkout.Session): PaymentEvent => {
  // 購入 ID を記録せずに作ったセッション（このアプリ以外で作ったものなど）はバグか設定ミスなので、例外にする
  if (session.client_reference_id === null) {
    throw new Error(`Checkout Session ${session.id} に購入 ID（client_reference_id）がありません`)
  }
  // 入金前の完了（コンビニ払いなどの非同期決済）は付与しない。支払い方法はカードに限っているので来ないはずだが、
  // 来たら例外にしてリトライ・隔離に回し、気づけるようにする（黙って付与すると、入金のないクレジットが残る）
  if (session.payment_status !== 'paid') {
    throw new Error(
      `Checkout Session ${session.id} は支払いが済んでいません（payment_status: ${session.payment_status}）`,
    )
  }
  // 一括払い（mode: 'payment'）の完了したセッションは、必ず支払い（Payment Intent）の ID を持つ（Webhook では展開されず文字列で届く）
  if (typeof session.payment_intent !== 'string') {
    throw new Error(`Checkout Session ${session.id} に支払いの ID（payment_intent）がありません`)
  }
  return {
    type: 'checkout_completed',
    purchaseId: session.client_reference_id,
    paymentIntentId: session.payment_intent,
  }
}

const toChargeRefunded = (charge: Stripe.Charge): PaymentEvent => {
  // Checkout で決済した Charge は必ず支払いの ID を持つ（Webhook では展開されず文字列で届く）
  if (typeof charge.payment_intent !== 'string') {
    throw new Error(`Charge ${charge.id} に支払いの ID（payment_intent）がありません`)
  }
  // 運用は全額返金だけ（未使用の購入を全額返す）。部分返金は取り消すクレジットを決めていないので反映せず、
  // 例外にしてリトライ・隔離に回し、人が気づけるようにする（部分返金でも charge.refunded は届き、refunded が false のまま）
  if (!charge.refunded) {
    throw new Error(
      `Charge ${charge.id} は部分返金です（amount: ${charge.amount}, amount_refunded: ${charge.amount_refunded}）`,
    )
  }
  return { type: 'charge_refunded', paymentIntentId: charge.payment_intent }
}
