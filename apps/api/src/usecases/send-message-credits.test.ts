import { truncateAllTables } from '@test/helpers/database'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { requireEnv } from '@/config'
import { createDb } from '@/infrastructure/db/client'
import { createConversationRepository } from '@/infrastructure/db/conversation-repository'
import { createCreditBalanceRepository } from '@/infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from '@/infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from '@/infrastructure/db/credit-ledger-repository'
import { createMessageRepository } from '@/infrastructure/db/message-repository'
import { createModelPriceRepository } from '@/infrastructure/db/model-price-repository'
import {
  conversations,
  creditBalances,
  creditGrants,
  creditLedgerEntries,
  modelPrices,
  models,
  users,
} from '@/infrastructure/db/schema'
import { createTransactionManager } from '@/infrastructure/db/transaction-manager'
import { FakeLlmClient } from '@/infrastructure/llm/fake-llm-client'
import type { LlmClient } from '@/usecases/ports/llm-client'
import { MODEL, type SendMessageEvent, type SendMessageInput, sendMessage } from './send-message'

describe('メッセージ送信のクレジット（sendMessage）', () => {
  const db = createDb({ connectionString: requireEnv('TEST_DATABASE_URL') })

  // 依存は本物のリポジトリ（実 PostgreSQL）を渡し、LLM だけ Fake にする（.claude/rules/testing.md）
  const send = (llm: LlmClient, input: SendMessageInput) =>
    sendMessage(
      {
        conversations: createConversationRepository(db),
        messages: createMessageRepository(db),
        modelPrices: createModelPriceRepository(db),
        llm,
        tx: createTransactionManager(db, (t) => ({
          messages: createMessageRepository(t),
          creditBalances: createCreditBalanceRepository(t),
          creditGrants: createCreditGrantRepository(t),
          creditLedger: createCreditLedgerRepository(t),
        })),
      },
      input,
    )

  const collect = async (events: AsyncIterable<SendMessageEvent>) => {
    const collected: SendMessageEvent[] = []
    for await (const event of events) collected.push(event)
    return collected
  }

  const createUserWithConversation = async () => {
    const [user] = await db.insert(users).values({ name: 'alice' }).returning()
    if (!user) throw new Error('準備: users の INSERT が行を返しませんでした')
    const [conversation] = await db.insert(conversations).values({ userId: user.id }).returning()
    if (!conversation) throw new Error('準備: conversations の INSERT が行を返しませんでした')
    return { userId: user.id, conversationId: conversation.id }
  }

  beforeEach(async () => {
    await truncateAllTables(db)
    const [model] = await db.insert(models).values({ name: MODEL }).returning()
    if (!model) throw new Error('準備: models の INSERT が行を返しませんでした')
    await db.insert(modelPrices).values({
      modelId: model.id,
      inputPerMillionTokens: 3_000,
      outputPerMillionTokens: 15_000,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    })
  })

  afterAll(async () => {
    await db.$client.end()
  })

  it('その月の初回に送信したとき LLM を呼ぶ前に 今月分の無償付与と台帳の付与の記録が作られる', async () => {
    const alice = await createUserWithConversation()
    // LLM が呼ばれた時点の付与を記録してから、Fake に応答させる
    const grantsWhenLlmCalled: (typeof creditGrants.$inferSelect)[] = []
    const fake = new FakeLlmClient(() => ({ inputTokens: 5, outputTokens: 3 }))
    const llm: LlmClient = {
      async *stream(request) {
        grantsWhenLlmCalled.push(...(await db.select().from(creditGrants)))
        yield* fake.stream(request)
      },
    }

    await collect(send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }))

    expect(grantsWhenLlmCalled).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        source: 'monthly_free',
        amount: 100,
      }),
    ])
    const [grant] = grantsWhenLlmCalled
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'monthly_grant')),
    ).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        type: 'monthly_grant',
        amount: 100,
        creditGrantId: grant?.id,
      }),
    ])
  })

  it('応答が完了したとき 消費クレジットが 付与の残量・残高から引かれ 台帳に消費の記録が残る', async () => {
    const alice = await createUserWithConversation()
    // 1,000 × 3,000 / 1M + 1,000 × 15,000 / 1M = 3 + 15 = 18 クレジット（出力は max_tokens 以内に収める）
    const llm = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))

    await collect(send(llm, { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }))

    const [grant] = await db.select().from(creditGrants)
    expect(grant).toMatchObject({ amount: 100, remaining: 82 })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 82 }),
    ])
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'consumption')),
    ).toEqual([
      expect.objectContaining({
        userId: alice.userId,
        amount: -18,
        creditGrantId: grant?.id,
      }),
    ])
  })

  it('完了済みの送信を同じ client_message_id で再送したとき 二重に消費されない', async () => {
    const alice = await createUserWithConversation()
    // 18 クレジット消費する応答（1 回目の送信で 100 → 82）
    const llm = new FakeLlmClient(() => ({ inputTokens: 1_000, outputTokens: 1_000 }))
    const input = { ...alice, clientMessageId: crypto.randomUUID(), content: 'hi' }
    await collect(send(llm, input))

    const events = await collect(send(llm, input))

    // 保存済みの応答が返るだけで、消費はされない
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(await db.select().from(creditBalances)).toEqual([
      expect.objectContaining({ userId: alice.userId, balance: 82 }),
    ])
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.type, 'consumption')),
    ).toHaveLength(1)
  })
})
