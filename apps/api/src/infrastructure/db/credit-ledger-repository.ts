import type { CreditLedgerRepository } from '@/usecases/ports/credit-ledger-repository'
import type { DbExecutor } from './client'
import { creditLedgerEntries } from './schema'

export const createCreditLedgerRepository = (db: DbExecutor): CreditLedgerRepository => ({
  record: async (entry) => {
    await db.insert(creditLedgerEntries).values(entry)
  },
})
