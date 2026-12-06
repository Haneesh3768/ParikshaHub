import { eq } from "drizzle-orm";
import { Router } from "express";
import { db } from "../db/client.js";
import {
  applications,
  outboxEvents,
  paymentIntents,
  paymentReconciliationChecks,
  processedGatewayEvents,
} from "../db/schema.js";
import { decidePaymentTransition, type GatewayOutcome } from "./payment-domain.js";
import { verifyGatewayCallback } from "./signatures.js";

export const paymentRouter = Router();
const EXAM_FEE_PAISA = 50_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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