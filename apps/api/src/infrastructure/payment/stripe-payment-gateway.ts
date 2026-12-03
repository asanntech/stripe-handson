import Stripe from 'stripe'
import { err, ok, type Result } from '@/domain/result'
import type {
  CheckoutSession,
  CheckoutSessionRequest,
  PaymentGateway,
  PaymentGatewayError,
} from '@/usecases/ports/payment-gateway'

// 決済後に Stripe からユーザーを戻す先
export type CheckoutRedirectUrls = { successUrl: string; cancelUrl: string }

// Stripe Checkout（一括払い）でクレジットのパックを売る。
// 実 API への接続はテストモードのキーで手動確認する。リクエストの内容とエラーの振り分けは、SDK の fetch を差し替えたテストで確かめる（stripe-payment-gateway.test.ts）
export class StripePaymentGateway implements PaymentGateway {
  constructor(
    private readonly stripe: Stripe,
    private readonly redirectUrls: CheckoutRedirectUrls,
  ) {}

  async createCheckoutSession({
    idempotencyKey,
    purchaseId,
    credits,
    amountJpy,
  }: CheckoutSessionRequest): Promise<Result<CheckoutSession, PaymentGatewayError>> {
    try {
      const session = await this.stripe.checkout.sessions.create(
        {
          mode: 'payment',
          // 支払い方法はカードだけにする（コンビニ払いなどの非同期決済は、入金前に checkout.session.completed が届くため）。
          // 指定しないと、ダッシュボードで有効にした支払い方法がそのまま出る。この API バージョンでは payment_method_types がなく、
          // 有効な支払い方法をこのリストで絞り込む
          allowed_payment_method_types: ['card'],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'jpy',
                unit_amount: amountJpy,
                product_data: { name: `${credits} クレジット` },
              },
            },
          ],
          // Webhook（第 6 章）で、決済の完了をどの購入に反映するかを引くために記録する
          client_reference_id: purchaseId,
          metadata: { purchase_id: purchaseId },
          success_url: this.redirectUrls.successUrl,
          cancel_url: this.redirectUrls.cancelUrl,
        },
        // 同じ購入の再試行（タイムアウト後の再送・SDK の自動再試行）で 2 つ目のセッションを作らない
        { idempotencyKey },
      )
      // url が null になるのは埋め込み型の Checkout だけ（ここでは使わないので、来たら設定のバグ）
      if (session.url === null)
        throw new Error(`Checkout Session ${session.id} に URL がありません`)
      return ok({ id: session.id, url: session.url })
    } catch (error) {
      // 通信の失敗・Stripe 側の障害・レート制限だけを想定内とし、同じ Idempotency-Key での再送に任せる。
      // パラメーターの誤りや認証の失敗などはバグか設定ミスなので、例外のまま投げる（500）
      if (isRetryable(error)) return err({ type: 'checkout_unavailable', cause: error })
      throw error
    }
  }
}

// 同じ Idempotency-Key で再送すれば回復しうる失敗（タイムアウトを含む通信の失敗・Stripe 側の 5xx・
// 同じキーのリクエストが Stripe 側でまだ処理中の 409・レート制限）。
// SDK は 400 / 401 / 402 / 403 / 404 / 429 以外のステータスを StripeAPIError にするため、409 も StripeAPIError に入る
// （同じキーの同時の再送で、SDK の再試行を使い切っても 500 ではなく 503 になるのはこのため）
const isRetryable = (error: unknown): boolean =>
  error instanceof Stripe.errors.StripeConnectionError ||
  error instanceof Stripe.errors.StripeAPIError ||
  error instanceof Stripe.errors.StripeRateLimitError
