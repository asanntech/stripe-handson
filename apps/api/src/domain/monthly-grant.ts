import { TZDate } from '@date-fns/tz'
import { addMonths, format, startOfMonth } from 'date-fns'

// 月次の無償付与の期間。JST の暦月で付与し、その月末（翌月 1 日 0:00 JST）に失効する（plan.md「月次付与と失効」）
export type MonthlyGrantPeriod = {
  // 付与月（その月の 1 日。YYYY-MM-DD）。(user_id, grant_month) のユニーク制約で二重付与を防ぐ
  grantMonth: string
  // 失効日時（翌月 1 日 0:00 JST）。この日時ちょうどからは翌月に属する
  expiresAt: Date
}

const TIME_ZONE = 'Asia/Tokyo'

export const monthlyGrantPeriod = (at: Date): MonthlyGrantPeriod => {
  // TZDate を渡すと、date-fns の月初・加算・書式が JST の暦で計算される（実行環境のタイムゾーンに依らない）
  const monthStart = startOfMonth(new TZDate(at, TIME_ZONE))
  return {
    grantMonth: format(monthStart, 'yyyy-MM-dd'),
    expiresAt: new Date(addMonths(monthStart, 1).getTime()),
  }
}
