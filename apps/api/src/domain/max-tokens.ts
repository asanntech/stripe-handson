import { TOKENS_PER_PRICE_UNIT, type UnitPrice } from '@/domain/credit'
import { OVERDRAFT_LIMIT } from '@/domain/overdraft'

// 1 回の送信で出力させるトークン数の既定の上限
export const DEFAULT_MAX_TOKENS = 1024

// 「残高 ＋ 超過上限」のクレジットで買える出力トークン数を max_tokens にする（既定の上限を超えない）。
// 単独の送信では残高が −超過上限 を下回らないようにするため。端数は上限を超えない側（切り捨て）に丸める。
// 入力トークン数は送信前に分からないので数えない（入力分の超過は切り捨てと CHECK で受け止める）
export const calculateMaxTokens = ({
  balance,
  price,
}: {
  balance: number
  price: UnitPrice
}): number => {
  // 無料なら残高で絞る必要がない
  if (price.outputPerMillionTokens === 0) return DEFAULT_MAX_TOKENS
  const affordable = Math.floor(
    ((balance + OVERDRAFT_LIMIT) * TOKENS_PER_PRICE_UNIT) / price.outputPerMillionTokens,
  )
  return Math.min(affordable, DEFAULT_MAX_TOKENS)
}
