import { describe, expect, it } from 'vitest'
import { calculateMaxTokens } from '@/domain/max-tokens'

describe('max_tokens の算出', () => {
  it('残高 ＋ 超過上限で買える出力トークン数が既定の上限より少ないとき その数を返す', () => {
    // (1 + 20) クレジット × 1M / 30,000 = 700 トークン
    expect(
      calculateMaxTokens({
        balance: 1,
        price: { inputPerMillionTokens: 3_000, outputPerMillionTokens: 30_000 },
      }),
    ).toBe(700)
  })

  it('割り切れないとき 端数を切り捨てる（上限を超えない側に丸める）', () => {
    // (2 + 20) × 1M / 30,000 = 733.3… → 733
    expect(
      calculateMaxTokens({
        balance: 2,
        price: { inputPerMillionTokens: 3_000, outputPerMillionTokens: 30_000 },
      }),
    ).toBe(733)
  })

  it('買える出力トークン数が既定の上限（1024）以上のとき 1024 を返す', () => {
    // (100 + 20) × 1M / 15,000 = 8,000 → 1024
    expect(
      calculateMaxTokens({
        balance: 100,
        price: { inputPerMillionTokens: 3_000, outputPerMillionTokens: 15_000 },
      }),
    ).toBe(1024)
  })

  it('出力単価が 0（無料）のとき 既定の上限（1024）を返す', () => {
    expect(
      calculateMaxTokens({
        balance: 1,
        price: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 },
      }),
    ).toBe(1024)
  })
})
