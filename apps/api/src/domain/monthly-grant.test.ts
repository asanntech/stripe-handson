import { describe, expect, it } from 'vitest'
import { monthlyGrantPeriod } from '@/domain/monthly-grant'

describe('月次付与の期間（JST 暦月）', () => {
  it('月の途中の日時を渡したとき その月を付与月とし 翌月 1 日 0:00 JST を失効日時とする', () => {
    const period = monthlyGrantPeriod(new Date('2026-11-15T03:00:00Z'))

    // 2026-12-01 00:00 JST = 2026-11-30 15:00 UTC
    expect(period).toEqual({
      grantMonth: '2026-11-01',
      expiresAt: new Date('2026-11-30T15:00:00Z'),
    })
  })

  it('12 月の日時を渡したとき 失効日時は翌年 1 月 1 日 0:00 JST になる', () => {
    const period = monthlyGrantPeriod(new Date('2026-12-10T00:00:00Z'))

    // 2027-01-01 00:00 JST = 2026-12-31 15:00 UTC
    expect(period).toEqual({
      grantMonth: '2026-12-01',
      expiresAt: new Date('2026-12-31T15:00:00Z'),
    })
  })

  it('UTC では月末だが JST では翌月 1 日の日時を渡したとき JST の翌月を付与月とする', () => {
    // 2027-01-31 15:00 UTC = 2027-02-01 00:00 JST（失効日時ちょうどは翌月に属する）
    const period = monthlyGrantPeriod(new Date('2027-01-31T15:00:00Z'))

    // 2027-03-01 00:00 JST = 2027-02-28 15:00 UTC
    expect(period).toEqual({
      grantMonth: '2027-02-01',
      expiresAt: new Date('2027-02-28T15:00:00Z'),
    })
  })
})
