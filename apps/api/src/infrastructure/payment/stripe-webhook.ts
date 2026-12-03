import type Stripe from 'stripe'
import { ok, type Result } from '@/domain/result'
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
    const event = this.stripe.webhooks.constructEvent(rawBody, signature ?? '', this.options.secret)
    return ok({ eventId: event.id, type: event.type, payload: event })
  }
}
