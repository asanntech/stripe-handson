ALTER TYPE "public"."stripe_event_status" ADD VALUE 'processed';--> statement-breakpoint
ALTER TABLE "stripe_events" ADD COLUMN "processed_at" timestamp with time zone;