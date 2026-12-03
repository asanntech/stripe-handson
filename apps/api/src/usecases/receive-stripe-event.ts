import { ok, type Result } from '@/domain/result'
import type { StripeEventInbox } from '@/usecases/ports/stripe-event-inbox'
import type { InvalidSignatureError, StripeWebhook } from '@/usecases/ports/stripe-webhook'

type Deps = {
  stripeWebhook: StripeWebhook
  stripeEvents: StripeEventInbox
}

// Webhook を受け取る: 署名を検証して受信箱に保存するだけ（業務処理はワーカーが行い、Stripe にはすぐ 200 を返す）
export const receiveStripeEvent = async (
  deps: Deps,
  request: { rawBody: string; signature: string | null },
): Promise<Result<void, InvalidSignatureError>> => {
  const event = deps.stripeWebhook.verify(request)
  if (!event.ok) return event
  await deps.stripeEvents.save(event.value)
  return ok(undefined)
}
