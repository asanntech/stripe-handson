import { describe, expect, it } from 'vitest'
import { applyOverdraftLimit } from '@/domain/overdraft'

describe('超過上限の適用', () => {
  it('消費後の残高が −上限（−20）以上のとき 全量を残高から引き 切り捨てはない', () => {
    // 5 − 18 = −13（13 は未精算として次回の付与・購入で相殺する）
    expect(applyOverdraftLimit({ balance: 5, credits: 18 })).toEqual({ charged: 18, writtenOff: 0 })
  })

  it('消費後の残高が −上限 を下回るとき −上限 までだけ引き 超えた分を切り捨てる', () => {
    // 5 − 36 = −31 になるところを −20 で止める（25 を引き、11 を切り捨て）
    expect(applyOverdraftLimit({ balance: 5, credits: 36 })).toEqual({
      charged: 25,
      writtenOff: 11,
    })
  })

  it('すでに残高がマイナスのとき（同時送信の後発）残りの上限までだけ引き 超えた分を切り捨てる', () => {
    // −13 から −20 までの 7 だけ引き、残り 11 を切り捨て
    expect(applyOverdraftLimit({ balance: -13, credits: 18 })).toEqual({
      charged: 7,
      writtenOff: 11,
    })
  })

  it('消費後の残高がちょうど −上限 のとき 全量を引き 切り捨てはない', () => {
    expect(applyOverdraftLimit({ balance: 0, credits: 20 })).toEqual({ charged: 20, writtenOff: 0 })
  })
})
