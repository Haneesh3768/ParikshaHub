CREATE TABLE "payment_reconciliation_checks" (
	"event_id" text PRIMARY KEY NOT NULL,
	"payment_intent_id" uuid NOT NULL,
	"gateway_status" text NOT NULL,
	"local_status" text NOT NULL,
	"resolution" text NOT NULL,
	"gateway_transaction_reference" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "processed_gateway_events" ADD COLUMN "source" text DEFAULT 'callback' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_reconciliation_checks" ADD CONSTRAINT "payment_reconciliation_checks_payment_intent_id_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE no action;