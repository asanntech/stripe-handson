import { eq } from 'drizzle-orm'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { modelPrices, models, users } from '@/infrastructure/db/schema'
import { MODEL } from '@/usecases/send-message'

// 開発用 DB の初期データ（何度実行しても同じ状態になる）。
// 単価を登録・改定する API と、ユーザーを作る API はスコープ外のため、送信・購入に必要な単価とユーザーをここで入れる
const db = createDb({ connectionString: requireEnv('DATABASE_URL') })

// 手動確認で X-User-Id に指定する開発用ユーザー（ID を固定して、毎回調べずに使えるようにする）
const DEV_USER = { id: '00000000-0000-4000-8000-000000000001', name: 'alice' }

try {
  const insertedUsers = await db
    .insert(users)
    .values(DEV_USER)
    .onConflictDoNothing({ target: users.id })
    .returning({ id: users.id })
  console.log(
    insertedUsers.length > 0
      ? `seed: 開発用ユーザー ${DEV_USER.name}（${DEV_USER.id}）を登録しました`
      : `seed: 開発用ユーザー ${DEV_USER.name}（${DEV_USER.id}）は登録済みです`,
  )

  await db.insert(models).values({ name: MODEL }).onConflictDoNothing({ target: models.name })
  const [model] = await db.select().from(models).where(eq(models.name, MODEL))
  if (!model) throw new Error(`モデル ${MODEL} が見つかりません`)
  // 単価表は追記のみ（UPDATE はトリガーで拒否される）なので、既にある行は変えない
  const inserted = await db
    .insert(modelPrices)
    .values({
      modelId: model.id,
      inputPerMillionTokens: 3_000,
      outputPerMillionTokens: 15_000,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    })
    .onConflictDoNothing({ target: [modelPrices.modelId, modelPrices.effectiveFrom] })
    .returning({ id: modelPrices.id })
  console.log(
    inserted.length > 0
      ? `seed: ${MODEL} の単価を登録しました`
      : `seed: ${MODEL} の単価は登録済みのため変更しませんでした`,
  )
} finally {
  await db.$client.end()
}
