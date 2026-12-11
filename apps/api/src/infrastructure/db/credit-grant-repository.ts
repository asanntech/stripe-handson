import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import type { CreditGrantRepository } from '@/usecases/ports/credit-grant-repository'
import type { DbExecutor } from './client'
import { creditGrants } from './schema'

// 失効日時を過ぎたのに残量がある付与（失効の対象）。
// 失効バッチは対象のユーザーを取得してからユーザーごとに失効対象を引き直すので、両方のクエリで同じ条件を使う
// （ずれると、取得されるのに失効しないユーザーを取り直し続け、バッチが終わらない）
const overdue = (at: Date) => and(gt(creditGrants.remaining, 0), lte(creditGrants.expiresAt, at))

export const createCreditGrantRepository = (db: DbExecutor): CreditGrantRepository => ({
  createMonthly: async (grant) => {
    const [row] = await db
      .insert(creditGrants)
      .values({ ...grant, source: 'monthly_free' })
      .onConflictDoNothing({ target: [creditGrants.userId, creditGrants.grantMonth] })
      .returning({ id: creditGrants.id })
    return row ?? null
  },

  createPurchase: async (grant) => {
    const [row] = await db
      .insert(creditGrants)
      .values({ ...grant, source: 'purchase' })
      .returning({ id: creditGrants.id })
    if (!row) throw new Error('credit_grants の INSERT が行を返しませんでした')
    return row
  },

  findActive: ({ userId, at }) =>
    db
      .select({ grantId: creditGrants.id, remaining: creditGrants.remaining })
      .from(creditGrants)
      .where(
        and(
          eq(creditGrants.userId, userId),
          gt(creditGrants.remaining, 0),
          // 失効バッチの実行有無に関わらず、失効日時を過ぎた付与は使わない（plan.md「クレジットモデル」）
          or(isNull(creditGrants.expiresAt), gt(creditGrants.expiresAt, at)),
        ),
      )
      // 消費順: 失効が早いもの（無償）→ 失効なし（購入分）、同じなら古い順。id は同時刻の並びを決めるため
      .orderBy(
        sql`${creditGrants.expiresAt} ASC NULLS LAST`,
        asc(creditGrants.createdAt),
        asc(creditGrants.id),
      ),

  findExpired: ({ userId, at }) =>
    db
      .select({ grantId: creditGrants.id, remaining: creditGrants.remaining })
      .from(creditGrants)
      .where(and(eq(creditGrants.userId, userId), overdue(at))),

  findUserIdsWithExpired: async ({ at, limit }) => {
    const rows = await db
      .selectDistinct({ userId: creditGrants.userId })
      .from(creditGrants)
      .where(overdue(at))
      .limit(limit)
    return rows.map(({ userId }) => userId)
  },

  findByPurchaseId: async (purchaseId) => {
    const [row] = await db
      .select({ grantId: creditGrants.id, remaining: creditGrants.remaining })
      .from(creditGrants)
      .where(eq(creditGrants.purchaseId, purchaseId))
    return row ?? null
  },

  updateRemaining: async ({ grantId, remaining }) => {
    await db.update(creditGrants).set({ remaining }).where(eq(creditGrants.id, grantId))
  },
})
