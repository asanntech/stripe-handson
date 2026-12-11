import { sql } from 'drizzle-orm'
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'
import { OVERDRAFT_LIMIT } from '@/domain/overdraft'

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

export const conversations = pgTable('conversations', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid()
    .notNull()
    .references(() => users.id),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

export const userMessageStatus = pgEnum('user_message_status', [
  'generating',
  'completed',
  'failed',
])

// ユーザーの送信。受付時に「生成中」で INSERT し、応答の保存とともに「完了」にする
export const userMessages = pgTable(
  'user_messages',
  {
    id: uuid().primaryKey().defaultRandom(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id),
    clientMessageId: uuid().notNull(),
    content: text().notNull(),
    status: userMessageStatus().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // 二重送信（リトライ・連打）の判定は、先に SELECT せずこの制約で行う
  (t) => [
    unique('user_messages_conversation_id_client_message_id_unique').on(
      t.conversationId,
      t.clientMessageId,
    ),
  ],
)

// LLM の応答。送信 1 回につき 1 行（応答が完了したときだけ作られる）
export const assistantMessages = pgTable(
  'assistant_messages',
  {
    id: uuid().primaryKey().defaultRandom(),
    userMessageId: uuid()
      .notNull()
      .references(() => userMessages.id),
    content: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // 送信 1 回に応答は 1 つだけ（アプリの排他をすり抜けた二重保存を止める最後の砦）
  (t) => [unique('assistant_messages_user_message_id_unique').on(t.userMessageId)],
)

// LLM のモデル（マスタ）。単価は履歴を持つので model_prices に置く（models 1 : N model_prices）
export const models = pgTable('models', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull().unique(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

// 単価表（履歴）。改定は既存行を UPDATE せず、新しい適用開始日時の行を追加する。
// UPDATE / DELETE はトリガーで拒否する（drizzle/0008_model_prices_append_only.sql。Drizzle のスキーマでは表せない）。
// 単価は 100 万トークンあたりのクレジット（整数）
export const modelPrices = pgTable(
  'model_prices',
  {
    id: uuid().primaryKey().defaultRandom(),
    modelId: uuid()
      .notNull()
      .references(() => models.id),
    inputPerMillionTokens: integer().notNull(),
    outputPerMillionTokens: integer().notNull(),
    effectiveFrom: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('model_prices_model_id_effective_from_unique').on(t.modelId, t.effectiveFrom),
    // 負の単価は「使うと残高が増える」記録を生む。単価表は追記のみで消せないため、入口で止める（0 は無料として許す）
    check(
      'model_prices_non_negative',
      sql`${t.inputPerMillionTokens} >= 0 AND ${t.outputPerMillionTokens} >= 0`,
    ),
  ],
)

// 利用履歴。適用した単価は model_prices の行を参照する（単価表は追記のみなので、参照先の単価は変わらない）
export const usageRecords = pgTable(
  'usage_records',
  {
    id: uuid().primaryKey().defaultRandom(),
    userMessageId: uuid()
      .notNull()
      .references(() => userMessages.id),
    modelPriceId: uuid()
      .notNull()
      .references(() => modelPrices.id),
    inputTokens: integer().notNull(),
    outputTokens: integer().notNull(),
    credits: integer().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 送信 1 回につき利用記録は 1 つだけ（二重課金を止める最後の砦）
    unique('usage_records_user_message_id_unique').on(t.userMessageId),
    check(
      'usage_records_non_negative',
      sql`${t.inputTokens} >= 0 AND ${t.outputTokens} >= 0 AND ${t.credits} >= 0`,
    ),
  ],
)

// 付与の出どころ。monthly_free: 毎月の無償付与（月末失効）/ purchase: プリペイド購入（有償・失効なし。第 5 章）
export const creditGrantSource = pgEnum('credit_grant_source', ['monthly_free', 'purchase'])

// クレジット付与。残高は付与ごとの残量に分かれていて、消費は失効が早い付与から引く（plan.md「クレジットモデル」）
export const creditGrants = pgTable(
  'credit_grants',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    source: creditGrantSource().notNull(),
    amount: integer().notNull(),
    remaining: integer().notNull(),
    // 無償付与の対象月（その月の 1 日）。購入分は null
    grantMonth: date({ mode: 'string' }),
    // 失効日時。購入分は失効しないので null
    expiresAt: timestamp({ withTimezone: true }),
    // 購入分の付与の元になった購入。無償付与は null
    purchaseId: uuid().references(() => purchases.id),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 無償付与はユーザーごとに月 1 回だけ（二重付与を止める最後の砦）。購入分は grant_month が null なので対象外
    unique('credit_grants_user_id_grant_month_unique').on(t.userId, t.grantMonth),
    // 購入 1 件につき付与は 1 つだけ（二重付与を止める最後の砦）。無償付与は purchase_id が null なので対象外
    unique('credit_grants_purchase_id_unique').on(t.purchaseId),
    // 残量は付与額を超えず、0 未満にもしない（足りない分は未精算として残高をマイナスにする）
    check(
      'credit_grants_remaining_within_amount',
      sql`${t.remaining} >= 0 AND ${t.remaining} <= ${t.amount}`,
    ),
    // 無償付与は付与月と失効日時を必ず持つ（付与月がないと月 1 回のユニーク制約が効かず、失効日時がないと失効しない）
    // 購入分の付与だけが購入を指し、必ず指す（指さないと、どの購入の付与か追えず UNIQUE (purchase_id) も効かない）
    check(
      'credit_grants_purchase_has_purchase',
      sql`(${t.source} = 'purchase') = (${t.purchaseId} IS NOT NULL)`,
    ),
    check(
      'credit_grants_monthly_free_has_period',
      sql`${t.source} <> 'monthly_free' OR (${t.grantMonth} IS NOT NULL AND ${t.expiresAt} IS NOT NULL)`,
    ),
    // 失効バッチが失効対象（失効日時を過ぎたのに残量がある付与）を引くための部分インデックス。
    // 残量 0 の付与（使い切った・失効済み）は対象にならないので入れず、付与が増えても小さく保つ
    index('credit_grants_overdue_idx').on(t.expiresAt).where(sql`${t.remaining} > 0`),
  ],
)

// 残高行。ユーザーごとに 1 行で、残高のキャッシュを持つ（正は付与の残量と台帳）。
// ロックの起点（クレジットを更新する Tx は最初にこの行を FOR UPDATE する）。初回の残高参照・送信のときに作る
export const creditBalances = pgTable(
  'credit_balances',
  {
    userId: uuid()
      .primaryKey()
      .references(() => users.id),
    balance: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 残高は −超過上限 までしか下げない（アプリの計算を誤ったときの最後の砦。plan.md「課金タイミングと超過ポリシー」）
    check(
      'credit_balances_within_overdraft_limit',
      sql`${t.balance} >= ${sql.raw(String(-OVERDRAFT_LIMIT))}`,
    ),
  ],
)

// 台帳の記録の種類。monthly_grant: 月次の無償付与 / purchase: 購入 / consumption: 応答の完了による消費 / expiration: 失効 / overdraft: 未精算 / write_off: 切り捨て / settlement: 相殺 / overdraft_settled: 未精算の解消 / refund: 返金
export const creditLedgerEntryType = pgEnum('credit_ledger_entry_type', [
  'monthly_grant',
  'consumption',
  'expiration',
  // 付与の残量で足りずに、残高をマイナスにした消費（未精算。次回の付与・購入で相殺する）
  'overdraft',
  // 未精算が超過上限を超えた分を引かずに戻す（事業者が負担する。正の値）
  'write_off',
  // 相殺: 付与のときに未精算分を新しい付与の残量から差し引く（付与を指す。負の値）
  'settlement',
  // 未精算の解消: 相殺した分の未精算を打ち消す（付与なし。正の値）
  'overdraft_settled',
  // 購入: プリペイド購入による付与（購入分の付与を指す。正の値）
  'purchase',
  // 返金: ダッシュボードで返金された購入のクレジットを、その購入分の付与の残量から取り消す（付与を指す。負の値）
  'refund',
])

// 台帳。追記のみで、残高の増減を付与ごとに 1 行ずつ記録する（plan.md「テーブル」）
export const creditLedgerEntries = pgTable(
  'credit_ledger_entries',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    type: creditLedgerEntryType().notNull(),
    // 増減額（付与・購入は正、消費・失効・未精算は負）
    amount: integer().notNull(),
    // 対象の付与。未精算（overdraft）・切り捨て（write_off）はどの付与の残量も動かさないので null
    creditGrantId: uuid().references(() => creditGrants.id),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 付与を指さないのは未精算・切り捨て・未精算の解消だけ（普通の消費を付与なしで記録するバグを止める）。
    // type は text にして比べる。enum に足した値は、足した Tx のコミットまで enum として使えず、
    // マイグレーターは未適用のマイグレーションを 1 つの Tx で流すため（55P04 unsafe use of new value）
    check(
      'credit_ledger_entries_grant_only_when_required',
      sql`(${t.creditGrantId} IS NULL) = (${t.type}::text IN ('overdraft', 'write_off', 'overdraft_settled'))`,
    ),
  ],
)

// 購入の状態。pending: 未決済（Checkout Session の作成前後）/ paid: 支払済み（Checkout の決済完了を Webhook で受けた）/
// refunded: 返金済み（ダッシュボードでの全額返金を Webhook で受けた）
export const purchaseStatus = pgEnum('purchase_status', ['pending', 'paid', 'refunded'])

// 購入。決済の正本は Stripe で、これはその写し（plan.md「目的」）。
// Checkout Session を作る前に作り、purchase.id を Stripe 側の Idempotency-Key にする
export const purchases = pgTable(
  'purchases',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    // 購入 API の Idempotency-Key ヘッダー（再送で購入を作り直さないため）
    idempotencyKey: uuid().notNull(),
    status: purchaseStatus().notNull(),
    // 購入時点のパック・クレジット数・金額（パックの定義が変わっても、この購入の内容は変えない）
    packId: text().notNull(),
    credits: integer().notNull(),
    amountJpy: integer().notNull(),
    // Checkout Session。作成前や、作成がタイムアウトして結果を受け取れなかったときは null
    checkoutSessionId: text(),
    checkoutUrl: text(),
    // 支払い（Stripe の Payment Intent）の ID。Checkout の完了を Webhook で受けたときに保存する（未決済なら null）。
    // 返金（charge.refunded）は支払いの ID しか持たないので、これで購入を引く
    paymentIntentId: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // 同じユーザーの同じ冪等キーは同じ購入（再送の判定は、先に SELECT せずこの制約で行う）。キーの名前空間はユーザーごと
  (t) => [
    unique('purchases_user_id_idempotency_key_unique').on(t.userId, t.idempotencyKey),
    // Checkout Session 1 つは購入 1 件のもの（Webhook は client_reference_id で購入を引くが、セッションの取り違えを止める最後の砦）
    unique('purchases_checkout_session_id_unique').on(t.checkoutSessionId),
    // 支払い 1 つは購入 1 件のもの（返金は支払いの ID で購入を引くので、取り違えを止める最後の砦）
    unique('purchases_payment_intent_id_unique').on(t.paymentIntentId),
    // Checkout Session の ID と URL は両方あるか両方ないか（片方だけだと「未保存」と読まれ、Stripe を呼び直してしまう）
    check(
      'purchases_checkout_session_complete',
      sql`(${t.checkoutSessionId} IS NULL) = (${t.checkoutUrl} IS NULL)`,
    ),
  ],
)

// 受信箱のイベントの状態。pending: 未処理 / processed: 処理済み（処理対象外の種類も含む）/
// quarantined: 隔離（失敗が上限に達したので、ワーカーはもう取得しない。原因を調べて手で再処理する）
export const stripeEventStatus = pgEnum('stripe_event_status', [
  'pending',
  'processed',
  'quarantined',
])

// Webhook の受信箱。受信では署名を検証して保存するだけにし、業務処理はワーカーが行う（plan.md「Webhook 受信箱」）
export const stripeEvents = pgTable(
  'stripe_events',
  {
    id: uuid().primaryKey().defaultRandom(),
    // Stripe のイベント ID（evt_...）
    eventId: text().notNull(),
    type: text().notNull(),
    // イベント本体（Stripe から届いたまま。処理時に種類ごとに必要な値を取り出す）
    payload: jsonb().notNull(),
    status: stripeEventStatus().notNull(),
    // 処理済みにした日時。未処理なら null
    processedAt: timestamp({ withTimezone: true }),
    // 処理に失敗した回数と、最後の失敗の内容（調査用）。失敗するたびに別の Tx で記録する
    attempts: integer().notNull().default(0),
    lastError: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // Stripe は同じイベントを再送する（200 を受け取れなかったときなど）。1 イベント 1 行にして二重処理を防ぐ
  (t) => [
    unique('stripe_events_event_id_unique').on(t.eventId),
    // ワーカーが未処理を受信順に取得するための部分インデックス。処理済み・隔離は対象外なので、
    // イベントが溜まっても未処理の分だけの大きさに収まる
    index('stripe_events_pending_idx').on(t.createdAt, t.id).where(sql`${t.status} = 'pending'`),
  ],
)
