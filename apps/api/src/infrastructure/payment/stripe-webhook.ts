import Stripe from 'stripe'
import { err, ok, type Result } from '@/domain/result'
import type {
  InvalidSignatureError,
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
}
