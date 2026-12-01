import { err, ok, type Result } from '@/domain/result'
import type {
  CheckoutSession,
  CheckoutSessionRequest,
  PaymentGateway,
  PaymentGatewayError,
} from '@/usecases/ports/payment-gateway'

// リクエストごとの振る舞い。テストや開発時に、リクエストを見て返す内容を決める
export type FakeCheckoutScenario = {
  // Stripe 側でセッションを作ったあと、応答が届かずタイムアウトする（作成済みなのに結果を受け取れない不整合を再現する）
  timeoutAfterCreate?: boolean
}

// Stripe の代わりに、Checkout Session をメモリ上に作る。
// Stripe と同じく、同じ冪等キーの再試行には最初に作ったセッションを返す
export class FakePaymentGateway implements PaymentGateway {
  private readonly sessions = new Map<string, CheckoutSession>()

  constructor(
    private readonly scenarioFor: (
      request: CheckoutSessionRequest,
    ) => FakeCheckoutScenario = () => ({}),
  ) {}

  // Stripe 側に作られたセッションの数（二重に作っていないことをテストで確かめる）
  get createdCount(): number {
    return this.sessions.size
  }

  async createCheckoutSession(
    request: CheckoutSessionRequest,
  ): Promise<Result<CheckoutSession, PaymentGatewayError>> {
    const scenario = this.scenarioFor(request)
    const session = this.findOrCreate(request.idempotencyKey)
    if (scenario.timeoutAfterCreate) {
      return err({
        type: 'checkout_unavailable',
        cause: new Error('Checkout Session の作成がタイムアウトしました'),
      })
    }
    return ok(session)
  }

  private findOrCreate(idempotencyKey: string): CheckoutSession {
    const existing = this.sessions.get(idempotencyKey)
    if (existing) return existing
    const id = `cs_test_${this.sessions.size + 1}`
    const session = { id, url: `https://checkout.stripe.com/c/pay/${id}` }
    this.sessions.set(idempotencyKey, session)
    return session
  }
}
