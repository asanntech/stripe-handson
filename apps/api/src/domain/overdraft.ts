// 超過上限: 残高がマイナスになってよい幅（plan.md「課金タイミングと超過（マイナス）ポリシー」）。
// credit_balances の CHECK (balance >= -20) と同じ値にする
export const OVERDRAFT_LIMIT = 20

export type OverdraftResult = {
  // 残高から引く量（残高 0 を下回った分は未精算として、次回の付与・購入で相殺する）
  charged: number
  // 残高が −上限 を下回るため引かずに切り捨てる量（事業者が負担する）
  writtenOff: number
}

// 消費量のうち、残高を −上限 まで引ける分と、それを超えて切り捨てる分に分ける。
// 単独の送信は max_tokens で上限内に収まるので、切り捨てが出るのは同時送信の合算で超えたときだけ
export const applyOverdraftLimit = ({
  balance,
  credits,
}: {
  balance: number
  credits: number
}): OverdraftResult => {
  const charged = Math.min(credits, balance + OVERDRAFT_LIMIT)
  return { charged, writtenOff: credits - charged }
}

// 付与のときに、未精算のうち新しい付与の残量から差し引く額（相殺額）。付与の残量を 0 未満にしないよう付与額を超えない。
// balance は付与を足す前の残高（マイナスの分が未精算）
export const calculateSettlement = ({
  balance,
  amount,
}: {
  balance: number
  amount: number
}): number => Math.min(Math.max(-balance, 0), amount)
