CREATE TYPE "public"."stripe_event_status" AS ENUM('pending');--> statement-breakpoint
CREATE TABLE "stripe_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "stripe_event_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
