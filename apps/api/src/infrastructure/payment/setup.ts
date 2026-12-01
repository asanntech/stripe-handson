import Stripe from 'stripe'

// Stripe のセットアップ。タイムアウトしたリクエストは SDK が同じ Idempotency-Key のまま再試行する
// （Checkout Session の作成では purchase.id を渡すので、再試行しても 2 つ目は作られない）
export const createStripe = ({ secretKey }: { secretKey: string }) =>
  new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 2 })
