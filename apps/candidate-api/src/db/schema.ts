import {
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const paymentStatus = pgEnum("payment_status", ["pending", "paid", "failed"]);

export const applications = pgTable(
  "applications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    candidateId: text("candidate_id").notNull(),
    status: text("status").notNull().default("submitted"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("applications_candidate_id_uq").on(table.candidateId)],
);

export const paymentIntents = pgTable(
  "payment_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "restrict" }),
    amountPaisa: integer("amount_paisa").notNull(),
    status: paymentStatus("status").notNull().default("pending"),
    gatewayTransactionReference: text("gateway_transaction_reference"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("payment_intents_application_id_uq").on(table.applicationId),
    uniqueIndex("payment_intents_gateway_reference_uq").on(table.gatewayTransactionReference),
  ],
);

export const objectionPayments = pgTable("objection_payments", {
  id: uuid("id").defaultRandom().primaryKey(), applicationId: uuid("application_id").notNull().references(() => applications.id, { onDelete: "restrict" }), questionId: text("question_id").notNull(), idempotencyKey: text("idempotency_key").notNull().unique(), amountPaisa: integer("amount_paisa").notNull().default(10_000), status: text("status").notNull().default("paid"), gatewayTransactionReference: text("gateway_transaction_reference").notNull().unique(), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const answerKeyObjections = pgTable("answer_key_objections", {
  id: uuid("id").defaultRandom().primaryKey(), paymentId: uuid("payment_id").notNull().unique().references(() => objectionPayments.id, { onDelete: "restrict" }), applicationId: uuid("application_id").notNull().references(() => applications.id, { onDelete: "restrict" }), questionId: text("question_id").notNull(), status: text("status").notNull().default("open"), decisionReason: text("decision_reason"), decidedAt: timestamp("decided_at", { withTimezone: true }), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const refundTransactions = pgTable("refund_transactions", {
  id: uuid("id").defaultRandom().primaryKey(), objectionId: uuid("objection_id").notNull().unique().references(() => answerKeyObjections.id, { onDelete: "restrict" }), idempotencyKey: text("idempotency_key").notNull().unique(), amountPaisa: integer("amount_paisa").notNull(), status: text("status").notNull().default("succeeded"), gatewayRefundReference: text("gateway_refund_reference").notNull().unique(), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const processedGatewayEvents = pgTable("processed_gateway_events", {
  eventId: text("event_id").primaryKey(),
  paymentIntentId: uuid("payment_intent_id")
    .notNull()
    .references(() => paymentIntents.id, { onDelete: "restrict" }),
  gatewayTransactionReference: text("gateway_transaction_reference").notNull(),
  result: text("result").notNull(),
  source: text("source").notNull().default("callback"),
  gatewayCreatedAt: timestamp("gateway_created_at", { withTimezone: true }).notNull().defaultNow(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

export const paymentReconciliationChecks = pgTable("payment_reconciliation_checks", {
  eventId: text("event_id").primaryKey(),
  paymentIntentId: uuid("payment_intent_id")
    .notNull()
    .references(() => paymentIntents.id, { onDelete: "restrict" }),
  gatewayStatus: text("gateway_status").notNull(),
  localStatus: text("local_status").notNull(),
  resolution: text("resolution").notNull(),
  gatewayTransactionReference: text("gateway_transaction_reference").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventType: text("event_type").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    dedupeKey: text("dedupe_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
  },
  (table) => [uniqueIndex("outbox_events_dedupe_key_uq").on(table.dedupeKey)],
);
