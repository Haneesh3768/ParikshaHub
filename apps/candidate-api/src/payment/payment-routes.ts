import { and, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { db } from "../db/client.js";
import {
  applications,
  answerKeyObjections,
  outboxEvents,
  objectionPayments,
  paymentIntents,
  paymentReconciliationChecks,
  processedGatewayEvents,
  refundTransactions,
} from "../db/schema.js";
import { decidePaymentTransition, type GatewayOutcome } from "./payment-domain.js";
import { verifyGatewayCallback } from "./signatures.js";

export const paymentRouter = Router();
const EXAM_FEE_PAISA = 50_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECTION_FEE_PAISA = 10_000;

paymentRouter.post("/applications", async (request, response, next) => {
  try {
    const candidateId = request.body?.candidateId;
    if (typeof candidateId !== "string" || candidateId.length < 1 || candidateId.length > 100) {
      response.status(400).json({ error: "candidateId is required" });
      return;
    }
    const application = await db.transaction(async (tx) => {
      const [created] = await tx.insert(applications).values({ candidateId })
        .onConflictDoNothing({ target: applications.candidateId }).returning();
      if (created) {
        await tx.insert(outboxEvents).values({
          eventType: "application.submitted",
          schemaVersion: 1,
          dedupeKey: "application.submitted:" + created.id,
          payload: { applicationId: created.id, candidateId },
        });
        return created;
      }
      const [existing] = await tx.select().from(applications)
        .where(eq(applications.candidateId, candidateId));
      return existing;
    });
    response.status(200).json({ applicationId: application.id, status: application.status });
  } catch (error) {
    next(error);
  }
});

paymentRouter.post("/applications/:applicationId/payment-intents", async (request, response, next) => {
  try {
    const applicationId = request.params.applicationId;
    if (!UUID_PATTERN.test(applicationId)) {
      response.status(400).json({ error: "invalid_application_id" });
      return;
    }

    const intent = await db.transaction(async (tx) => {
      const [application] = await tx.select().from(applications).where(eq(applications.id, applicationId));
      if (!application) return null;

      const [created] = await tx.insert(paymentIntents)
        .values({ applicationId, amountPaisa: EXAM_FEE_PAISA })
        .onConflictDoNothing({ target: paymentIntents.applicationId }).returning();

      if (created) {
        await tx.insert(outboxEvents).values({
          eventType: "payment.intent.created",
          schemaVersion: 1,
          dedupeKey: "payment.intent.created:" + created.id,
          payload: { paymentIntentId: created.id, applicationId, amountPaisa: created.amountPaisa },
        });
        return created;
      }

      const [existing] = await tx.select().from(paymentIntents)
        .where(eq(paymentIntents.applicationId, applicationId));
      return existing ?? null;
    });

    if (!intent) {
      response.status(404).json({ error: "application_not_found" });
      return;
    }
    response.status(200).json({
      paymentIntentId: intent.id,
      applicationId: intent.applicationId,
      amountPaisa: intent.amountPaisa,
      status: intent.status,
    });
  } catch (error) {
    next(error);
  }
});

paymentRouter.get("/applications/:applicationId/payment", async (request, response, next) => {
  try {
    const applicationId = request.params.applicationId;
    if (!UUID_PATTERN.test(applicationId)) {
      response.status(400).json({ error: "invalid_application_id" });
      return;
    }
    const [intent] = await db.select().from(paymentIntents)
      .where(eq(paymentIntents.applicationId, applicationId));
    if (!intent) {
      response.status(404).json({ error: "payment_intent_not_found" });
      return;
    }
    response.json({
      paymentIntentId: intent.id,
      status: intent.status,
      amountPaisa: intent.amountPaisa,
    });
  } catch (error) {
    next(error);
  }
});

paymentRouter.get("/payment-intents/:paymentIntentId", async (request, response, next) => {
  try {
    const paymentIntentId = request.params.paymentIntentId;
    if (!UUID_PATTERN.test(paymentIntentId)) {
      response.status(400).json({ error: "invalid_payment_intent_id" });
      return;
    }
    const [intent] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, paymentIntentId));
    if (!intent) {
      response.status(404).json({ error: "payment_intent_not_found" });
      return;
    }
    response.json({
      paymentIntentId: intent.id,
      applicationId: intent.applicationId,
      status: intent.status,
      amountPaisa: intent.amountPaisa,
    });
  } catch (error) {
    next(error);
  }
});

// The local simulator treats objection capture/refund as gateway-accepted. It keeps
// the money ledger and domain decision in one transaction; a real gateway adapter
// can replace these two simulator boundaries without changing the idempotency keys.
paymentRouter.post("/applications/:applicationId/objections", async (request, response, next) => {
  try {
    const applicationId = request.params.applicationId;
    const { questionId, idempotencyKey } = request.body ?? {};
    if (!UUID_PATTERN.test(applicationId) || typeof questionId !== "string" || !questionId.trim() || questionId.length > 100 || typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      response.status(400).json({ error: "valid_application_question_and_idempotency_key_required" });
      return;
    }
    const result = await db.transaction(async (tx) => {
      const [application] = await tx.select({ id: applications.id }).from(applications).where(eq(applications.id, applicationId));
      if (!application) return { kind: "not_found" as const };
      const [examPayment] = await tx.select({ id: paymentIntents.id }).from(paymentIntents).where(and(eq(paymentIntents.applicationId, applicationId), eq(paymentIntents.status, "paid")));
      if (!examPayment) return { kind: "exam_payment_required" as const };
      const [existing] = await tx.select().from(objectionPayments).where(eq(objectionPayments.idempotencyKey, idempotencyKey));
      if (existing) {
        if (existing.applicationId !== applicationId || existing.questionId !== questionId) return { kind: "conflict" as const };
        const [objection] = await tx.select().from(answerKeyObjections).where(eq(answerKeyObjections.paymentId, existing.id));
        return { kind: "existing" as const, payment: existing, objection };
      }
      const [payment] = await tx.insert(objectionPayments).values({ applicationId, questionId, idempotencyKey, amountPaisa: OBJECTION_FEE_PAISA, status: "paid", gatewayTransactionReference: `simulated-objection-capture:${idempotencyKey}` }).returning();
      if (!payment) throw new Error("objection_payment_insert_failed");
      const [objection] = await tx.insert(answerKeyObjections).values({ paymentId: payment.id, applicationId, questionId, status: "open" }).returning();
      await tx.insert(outboxEvents).values({ eventType: "answer_key.objection.paid", schemaVersion: 1, dedupeKey: `answer_key.objection.paid:${objection.id}`, payload: { objectionId: objection.id, applicationId, questionId, amountPaisa: OBJECTION_FEE_PAISA } });
      return { kind: "created" as const, payment, objection };
    });
    if (result.kind === "not_found") { response.status(404).json({ error: "application_not_found" }); return; }
    if (result.kind === "conflict") { response.status(409).json({ error: "idempotency_key_payload_mismatch" }); return; }
    if (result.kind === "exam_payment_required") { response.status(409).json({ error: "paid_exam_application_required" }); return; }
    response.status(result.kind === "created" ? 201 : 200).json({ objectionId: result.objection.id, paymentId: result.payment.id, applicationId, questionId, amountPaisa: result.payment.amountPaisa, paymentStatus: result.payment.status, status: result.objection.status, reused: result.kind === "existing" });
  } catch (error) { next(error); }
});

paymentRouter.post("/objections/:objectionId/decision", async (request, response, next) => {
  try {
    const objectionId = request.params.objectionId;
    const { outcome, reason } = request.body ?? {};
    if (!UUID_PATTERN.test(objectionId) || (outcome !== "upheld" && outcome !== "rejected") || typeof reason !== "string" || reason.trim().length < 3 || reason.length > 500) {
      response.status(400).json({ error: "valid_objection_outcome_and_reason_required" });
      return;
    }
    const result = await db.transaction(async (tx) => {
      const [objection] = await tx.select().from(answerKeyObjections).where(eq(answerKeyObjections.id, objectionId)).for("update");
      if (!objection) return { kind: "not_found" as const };
      if (objection.status !== "open") {
        if (objection.status !== outcome) return { kind: "conflict" as const };
        const [refund] = await tx.select().from(refundTransactions).where(eq(refundTransactions.objectionId, objection.id));
        return { kind: "existing" as const, objection, refund: refund ?? null };
      }
      const [payment] = await tx.select().from(objectionPayments).where(eq(objectionPayments.id, objection.paymentId)).for("update");
      if (!payment || payment.status !== "paid") return { kind: "payment_not_settled" as const };
      const decidedAt = new Date();
      const [updated] = await tx.update(answerKeyObjections).set({ status: outcome, decisionReason: reason.trim(), decidedAt }).where(eq(answerKeyObjections.id, objection.id)).returning();
      let refund = null;
      if (outcome === "upheld") {
        const [createdRefund] = await tx.insert(refundTransactions).values({ objectionId: objection.id, idempotencyKey: `objection-refund:${objection.id}`, amountPaisa: payment.amountPaisa, status: "succeeded", gatewayRefundReference: `simulated-objection-refund:${objection.id}` }).onConflictDoNothing({ target: refundTransactions.objectionId }).returning();
        refund = createdRefund ?? (await tx.select().from(refundTransactions).where(eq(refundTransactions.objectionId, objection.id)))[0] ?? null;
        await tx.update(objectionPayments).set({ status: "refunded" }).where(eq(objectionPayments.id, payment.id));
        await tx.insert(outboxEvents).values({ eventType: "answer_key.objection.refunded", schemaVersion: 1, dedupeKey: `answer_key.objection.refunded:${objection.id}`, payload: { objectionId: objection.id, paymentId: payment.id, applicationId: payment.applicationId, amountPaisa: payment.amountPaisa, refundId: refund?.id ?? null } }).onConflictDoNothing();
      }
      return { kind: "decided" as const, objection: updated, refund };
    });
    if (result.kind === "not_found") { response.status(404).json({ error: "objection_not_found" }); return; }
    if (result.kind === "conflict") { response.status(409).json({ error: "objection_already_decided_differently" }); return; }
    if (result.kind === "payment_not_settled") { response.status(409).json({ error: "objection_payment_not_settled" }); return; }
    response.status(result.kind === "decided" ? 200 : 200).json({ objectionId, status: result.objection.status, reason: result.objection.decisionReason, refund: result.refund, reused: result.kind === "existing" });
  } catch (error) { next(error); }
});

paymentRouter.get("/applications/:applicationId/objections/summary", async (request, response, next) => {
  try {
    const applicationId = request.params.applicationId;
    if (!UUID_PATTERN.test(applicationId)) { response.status(400).json({ error: "invalid_application_id" }); return; }
    const [objections] = await db.select({ count: sql<number>`count(*)::int` }).from(answerKeyObjections).where(eq(answerKeyObjections.applicationId, applicationId));
    const [refunds] = await db.select({ count: sql<number>`count(*)::int`, amountPaisa: sql<number>`coalesce(sum(${refundTransactions.amountPaisa}),0)::int` }).from(refundTransactions).innerJoin(answerKeyObjections, eq(refundTransactions.objectionId, answerKeyObjections.id)).where(eq(answerKeyObjections.applicationId, applicationId));
    const [paid] = await db.select({ count: sql<number>`count(*)::int`, amountPaisa: sql<number>`coalesce(sum(${objectionPayments.amountPaisa}),0)::int` }).from(objectionPayments).where(eq(objectionPayments.applicationId, applicationId));
    response.json({ applicationId, objectionCount: objections.count, paidCount: paid.count, amountChargedPaisa: paid.amountPaisa, refundCount: refunds.count, amountRefundedPaisa: refunds.amountPaisa });
  } catch (error) { next(error); }
});

paymentRouter.post(["/payment-callbacks", "/payment-reconciliations"], async (request, response, next) => {
  try {
    const secret = process.env.PAYMENT_WEBHOOK_SECRET;
    if (!secret) {
      response.status(503).json({ error: "payment_callback_verification_unavailable" });
      return;
    }
    if (!verifyGatewayCallback(request.body, request.header("x-gateway-signature"), secret)) {
      response.status(401).json({ error: "invalid_gateway_signature" });
      return;
    }

    const { eventId, paymentIntentId, outcome, gatewayTransactionReference, gatewayCreatedAt } = request.body ?? {};
    const source = request.path === "/payment-reconciliations" ? "status_query" : "callback";
    const gatewayTimestamp = typeof gatewayCreatedAt === "string" ? new Date(gatewayCreatedAt) : null;
    if (
      typeof eventId !== "string" || eventId.length < 1 || eventId.length > 200 ||
      typeof paymentIntentId !== "string" || !UUID_PATTERN.test(paymentIntentId) ||
      (outcome !== "success" && outcome !== "failure") ||
      typeof gatewayTransactionReference !== "string" ||
      gatewayTransactionReference.length < 1 || gatewayTransactionReference.length > 200 ||
      !gatewayTimestamp || Number.isNaN(gatewayTimestamp.getTime())
    ) {
      response.status(400).json({ error: "invalid_gateway_callback" });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [intent] = await tx.select().from(paymentIntents)
        .where(eq(paymentIntents.id, paymentIntentId)).for("update");
      if (!intent) return { kind: "not_found" as const };

      const [seen] = await tx.select({
        eventId: processedGatewayEvents.eventId,
        paymentIntentId: processedGatewayEvents.paymentIntentId,
      }).from(processedGatewayEvents).where(eq(processedGatewayEvents.eventId, eventId));
      if (seen) {
        return seen.paymentIntentId === paymentIntentId
          ? { kind: "duplicate" as const, status: intent.status }
          : { kind: "conflict" as const };
      }

      const transition = decidePaymentTransition(
        intent.status,
        intent.gatewayTransactionReference,
        outcome as GatewayOutcome,
        gatewayTransactionReference,
      );
      if (transition.kind === "conflict") return { kind: "conflict" as const };

      await tx.insert(processedGatewayEvents).values({
        eventId,
        paymentIntentId,
        gatewayTransactionReference,
        result: transition.status,
        source,
        gatewayCreatedAt: gatewayTimestamp,
      });

      let reconciliation: string | undefined;
      if (source === "status_query") {
        reconciliation = transition.kind === "changed"
          ? "gateway_authoritative_applied"
          : intent.status === "paid" && outcome === "failure"
            ? "disagreement_ignored"
            : "matched";
        await tx.insert(paymentReconciliationChecks).values({
          eventId,
          paymentIntentId,
          gatewayStatus: outcome,
          localStatus: intent.status,
          resolution: reconciliation,
          gatewayTransactionReference,
        });
      }

      if (transition.kind === "changed") {
        await tx.update(paymentIntents).set({
          status: transition.status,
          gatewayTransactionReference: transition.gatewayTransactionReference,
          updatedAt: new Date(),
        }).where(eq(paymentIntents.id, paymentIntentId));

        const eventType = transition.status === "paid" ? "payment.paid" : "payment.failed";
        await tx.insert(outboxEvents).values({
          eventType,
          schemaVersion: 1,
          dedupeKey: eventType + ":" + paymentIntentId,
          payload: {
            paymentIntentId,
            applicationId: intent.applicationId,
            amountPaisa: intent.amountPaisa,
            gatewayTransactionReference,
          },
        });
      }
      return { kind: "processed" as const, status: transition.status, reconciliation };
    });

    if (result.kind === "not_found") {
      response.status(404).json({ error: "payment_intent_not_found" });
      return;
    }
    if (result.kind === "conflict") {
      response.status(409).json({ error: "gateway_transaction_reference_conflict" });
      return;
    }
    response.status(200).json(result);
  } catch (error) {
    next(error);
  }
});
