// 購入できるクレジットのパック（プリペイド。有効期限なし）。購入時の内容は購入行に固定して保存する
export const CREDIT_PACKS = {
  small: { credits: 500, amountJpy: 500 },
  large: { credits: 2000, amountJpy: 1800 },
} as const

export type CreditPackId = keyof typeof CREDIT_PACKS
