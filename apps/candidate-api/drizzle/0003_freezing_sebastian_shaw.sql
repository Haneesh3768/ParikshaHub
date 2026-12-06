CREATE TABLE "answer_key_objections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"decision_reason" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_key_objections_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE TABLE "objection_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"amount_paisa" integer DEFAULT 10000 NOT NULL,
	"status" text DEFAULT 'paid' NOT NULL,
	"gateway_transaction_reference" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "objection_payments_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "objection_payments_gateway_transaction_reference_unique" UNIQUE("gateway_transaction_reference")
);
--> statement-breakpoint
CREATE TABLE "refund_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"objection_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"amount_paisa" integer NOT NULL,
	"status" text DEFAULT 'succeeded' NOT NULL,
	"gateway_refund_reference" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refund_transactions_objection_id_unique" UNIQUE("objection_id"),
	CONSTRAINT "refund_transactions_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "refund_transactions_gateway_refund_reference_unique" UNIQUE("gateway_refund_reference")
);
--> statement-breakpoint
ALTER TABLE "answer_key_objections" ADD CONSTRAINT "answer_key_objections_payment_id_objection_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."objection_payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_key_objections" ADD CONSTRAINT "answer_key_objections_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "objection_payments" ADD CONSTRAINT "objection_payments_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_transactions" ADD CONSTRAINT "refund_transactions_objection_id_answer_key_objections_id_fk" FOREIGN KEY ("objection_id") REFERENCES "public"."answer_key_objections"("id") ON DELETE restrict ON UPDATE no action;