import { ok } from '@/domain/result'
import type {
  CheckoutSession,
  CheckoutSessionRequest,
  PaymentGateway,
} from '@/usecases/ports/payment-gateway'

// Stripe の代わりに、Checkout Session をメモリ上に作る。
// Stripe と同じく、同じ冪等キーの再試行には最初に作ったセッションを返す
export class FakePaymentGateway implements PaymentGateway {
  private readonly sessions = new Map<string, CheckoutSession>()

  // Stripe 側に作られたセッションの数（二重に作っていないことをテストで確かめる）
  get createdCount(): number {
    return this.sessions.size
  }

  async createCheckoutSession({ idempotencyKey }: CheckoutSessionRequest) {
    const existing = this.sessions.get(idempotencyKey)
    if (existing) return ok(existing)
    const id = `cs_test_${this.sessions.size + 1}`
    const session = { id, url: `https://checkout.stripe.com/c/pay/${id}` }
    this.sessions.set(idempotencyKey, session)
    return ok(session)
  }
}
