ALTER TYPE "public"."credit_ledger_entry_type" ADD VALUE 'settlement';--> statement-breakpoint
ALTER TYPE "public"."credit_ledger_entry_type" ADD VALUE 'overdraft_settled';--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" DROP CONSTRAINT "credit_ledger_entries_grant_only_when_required";--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_grant_only_when_required" CHECK (("credit_ledger_entries"."credit_grant_id" IS NULL) = ("credit_ledger_entries"."type"::text IN ('overdraft', 'write_off', 'overdraft_settled')));