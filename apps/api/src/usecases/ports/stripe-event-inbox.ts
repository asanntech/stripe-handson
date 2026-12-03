import type { ReceivedStripeEvent } from './stripe-webhook'

// 受信箱の未処理のイベント（id は受信箱の行の ID。eventId は Stripe のイベント ID）
export type PendingStripeEvent = ReceivedStripeEvent & { id: string }

// Webhook の受信箱。想定外の DB エラー（接続断など）は例外のまま投げる（plan.md「エラーハンドリング方針」）
export interface StripeEventInbox {
  // 「未処理」で保存する。同じ event_id がすでにあれば何もしない（Stripe の再送）
  save(event: ReceivedStripeEvent): Promise<void>
  // 未処理のイベントを受信した順に 1 件、FOR UPDATE SKIP LOCKED でロックして取得する。なければ null
  // （処理と「処理済み」への更新を同じ Tx で行い、終わるまでほかのワーカーに取らせない。
  // ほかのワーカーがロック中の行は待たずに飛ばすので、複数のワーカーが別々のイベントを並行して処理できる）
  findNextPendingForUpdateSkipLocked(): Promise<PendingStripeEvent | null>
  markProcessed(id: string): Promise<void>
  // 処理の失敗を記録し（試行回数を 1 増やし、最後のエラーを残す）、増やしたあとの試行回数を返す。状態は変えない。
  // 未処理でなければ（ほかのワーカーが処理し終えていたら）何もせず null を返す
  recordFailure(failure: { id: string; error: string }): Promise<{ attempts: number } | null>
  // 未処理のイベントを「隔離」にする（ワーカーはもう取得しない）。未処理でなければ何もしない
  quarantine(id: string): Promise<void>
}
