import { requireEnv } from './config'
import { createDb } from './infrastructure/db/client'
import { createCreditBalanceRepository } from './infrastructure/db/credit-balance-repository'
import { createCreditGrantRepository } from './infrastructure/db/credit-grant-repository'
import { createCreditLedgerRepository } from './infrastructure/db/credit-ledger-repository'
import { createTransactionManager } from './infrastructure/db/transaction-manager'
import { logServerError } from './interfaces/log-server-error'
import { expireGrantsBatch } from './usecases/expire-grants-batch'

// 失効バッチのエントリーポイント兼コンポジションルート（plan.md「月次付与と失効」）。
// 1 回実行して終了する。定期実行は cron など外部のスケジューラに任せる（失効は月末に 1 回あればよく、常駐させない）
const db = createDb({ connectionString: requireEnv('DATABASE_URL') })
const deps = {
  tx: createTransactionManager(db, (t) => ({
    creditBalances: createCreditBalanceRepository(t),
    creditGrants: createCreditGrantRepository(t),
    creditLedger: createCreditLedgerRepository(t),
  })),
}

try {
  const { expiredUsers } = await expireGrantsBatch(deps, { at: new Date() })
  console.log(`expired overdue grants of ${expiredUsers} user(s)`)
} catch (error) {
  // 想定外の例外（DB の接続断など）は途中で止めてログに出し、終了コードでスケジューラに失敗を伝える。
  // 失効させ終えたユーザーはコミット済みで、残りは次回の実行で再開する
  logServerError(error, ['batch', 'expire-grants'])
  process.exitCode = 1
} finally {
  await db.$client.end()
}
