import { randomUUID } from 'node:crypto'
import type { Db } from '@/infrastructure/db/client'
import { purchases } from '@/infrastructure/db/schema'

// 購入分の付与（source = 'purchase'）の準備に使う、支払済みの購入を作って ID を返す
// （購入分の付与は購入を指す必要がある。credit_grants_purchase_has_purchase）。
// 購入の内容は付与の額と関係ないので固定にし、冪等キーは呼ぶたびに変える
export const createPaidPurchase = async (db: Db, userId: string): Promise<string> => {
  const [purchase] = await db
    .insert(purchases)
    .values({
      userId,
      idempotencyKey: randomUUID(),
      status: 'paid',
      packId: 'small',
      credits: 500,
      amountJpy: 500,
    })
    .returning({ id: purchases.id })
  if (!purchase) throw new Error('準備: purchases の INSERT が行を返しませんでした')
  return purchase.id
}
