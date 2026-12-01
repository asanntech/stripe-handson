import { describe, expect, it } from 'vitest'
import { allocateConsumption } from '@/domain/allocation'

describe('消費の引き当て', () => {
  it('先頭の付与の残量で足りるとき 先頭の付与からだけ引く', () => {
    const result = allocateConsumption(
      [
        { grantId: 'free', remaining: 100 },
        { grantId: 'purchase', remaining: 500 },
      ],
      30,
    )

    expect(result).toEqual({ allocations: [{ grantId: 'free', amount: 30 }], shortfall: 0 })
  })

  it('先頭の付与の残量で足りないとき 先頭を 0 まで引き 残りを次の付与から引く', () => {
    const result = allocateConsumption(
      [
        { grantId: 'free', remaining: 20 },
        { grantId: 'purchase-1', remaining: 15 },
        { grantId: 'purchase-2', remaining: 500 },
      ],
      50,
    )

    // 20（free を使い切る）+ 15（purchase-1 を使い切る）+ 15（purchase-2 から）= 50
    expect(result).toEqual({
      allocations: [
        { grantId: 'free', amount: 20 },
        { grantId: 'purchase-1', amount: 15 },
        { grantId: 'purchase-2', amount: 15 },
      ],
      shortfall: 0,
    })
  })

  it('付与の残量の合計で足りないとき すべての付与を 0 まで引き 足りない量を返す', () => {
    // 足りない分の扱い（未精算・切り捨て）は呼び出し側。ここでは量を返すだけ
    const result = allocateConsumption(
      [
        { grantId: 'free', remaining: 10 },
        { grantId: 'purchase', remaining: 5 },
      ],
      40,
    )

    expect(result).toEqual({
      allocations: [
        { grantId: 'free', amount: 10 },
        { grantId: 'purchase', amount: 5 },
      ],
      shortfall: 25,
    })
  })
})
