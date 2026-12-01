// 引き当ての対象になる付与（有効なものだけを、消費順に並べて渡す）
export type GrantRemaining = { grantId: string; remaining: number }

// 付与ごとに引く量（0 の付与は含めない）
export type Allocation = { grantId: string; amount: number }

export type AllocationResult = {
  allocations: Allocation[]
  // 付与の残量の合計で足りなかった量（呼び出し側が未精算・切り捨てとして扱う）
  shortfall: number
}

// 消費量を付与に引き当てる。並び順（消費順）は呼び出し側が決め、ここでは先頭から順に引く
export const allocateConsumption = (
  grants: GrantRemaining[],
  credits: number,
): AllocationResult => {
  const allocations: Allocation[] = []
  let rest = credits
  for (const { grantId, remaining } of grants) {
    if (rest === 0) break
    const amount = Math.min(remaining, rest)
    if (amount > 0) allocations.push({ grantId, amount })
    rest -= amount
  }
  return { allocations, shortfall: rest }
}
