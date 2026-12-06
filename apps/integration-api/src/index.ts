import { createHmac } from "node:crypto";
import { createHash } from "node:crypto";
import express from "express";

const app = express();
const port = Number(process.env.PORT ?? 3003);
const candidateApiUrl = process.env.CANDIDATE_API_URL ?? "http://localhost:3001";

app.use(express.json({ limit: "32kb" }));
app.use((request, response, next) => {
  const origin = request.header("origin") ?? "";
  if (/^http:\/\/(localhost|127\.0\.0\.1):3002$/.test(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  next();
});
app.get("/healthz", (_request, response) => {
  response.status(200).json({ status: "ok", service: "integration-api" });
});

type SimulatedDelivery = { deliveredAt: number | null };
const smsMessages = new Map<string, SimulatedDelivery>();
const whatsappMessages = new Map<string, SimulatedDelivery>();
let smsSendTimes: number[] = [];
app.post("/simulator/vendors/sms/messages", (request, response) => {
  if (process.env.SIMULATOR_ENABLED !== "true") return response.status(404).json({ error: "simulator_disabled" });
  const { messageId, candidateId, body } = request.body ?? {};
  if (typeof messageId !== "string" || typeof candidateId !== "string" || typeof body !== "string") return response.status(400).json({ error: "messageId_candidateId_and_body_required" });
  const prior = smsMessages.get(messageId);
  if (prior) return response.status(202).json({ accepted: true, duplicate: true, receiptExpected: prior.deliveredAt !== null });
  const now = Date.now();
  smsSendTimes = smsSendTimes.filter((sentAt) => sentAt > now - 1000);
  if (smsSendTimes.length >= 100) return response.status(429).json({ error: "sms_rate_limit", retryAfterMs: 1000 });
  smsSendTimes.push(now);
  const dropped = createHash("sha256").update(messageId).digest().readUInt16BE(0) % 50 === 0;
  smsMessages.set(messageId, { deliveredAt: dropped ? null : now + 150 });
  response.status(202).json({ accepted: true, duplicate: false, receiptExpected: !dropped });
});
app.get("/simulator/vendors/sms/receipts/:messageId", (request, response) => {
  const message = smsMessages.get(request.params.messageId);
  if (!message || message.deliveredAt === null || Date.now() < message.deliveredAt) return response.status(404).json({ delivered: false, receipt: "not_yet_available" });
  response.json({ delivered: true, channel: "sms" });
});
app.post("/simulator/vendors/whatsapp/messages", (request, response) => {
  if (process.env.SIMULATOR_ENABLED !== "true") return response.status(404).json({ error: "simulator_disabled" });
  const { messageId, candidateId, body } = request.body ?? {};
  if (typeof messageId !== "string" || typeof candidateId !== "string" || typeof body !== "string") return response.status(400).json({ error: "messageId_candidateId_and_body_required" });
  const prior = whatsappMessages.get(messageId);
  if (prior) return response.status(202).json({ accepted: true, duplicate: true });
  whatsappMessages.set(messageId, { deliveredAt: Date.now() + 500 });
  response.status(202).json({ accepted: true, duplicate: false });
});
app.get("/simulator/vendors/whatsapp/receipts/:messageId", (request, response) => {
  const message = whatsappMessages.get(request.params.messageId);
  if (!message || Date.now() < Number(message.deliveredAt)) return response.status(404).json({ delivered: false, receipt: "not_yet_available" });
  response.json({ delivered: true, channel: "whatsapp" });
});

app.post("/simulator/gateway/timeouts", (request, response) => {
  if (process.env.SIMULATOR_ENABLED !== "true") {
    response.status(404).json({ error: "simulator_disabled" });
    return;
  }
  const paymentIntentId = request.body?.paymentIntentId;
  if (typeof paymentIntentId !== "string") {
    response.status(400).json({ error: "paymentIntentId is required" });
    return;
  }
  response.status(200).json({ paymentIntentId, gatewayResponse: "timeout", callbackDelivered: false });
});

app.post("/simulator/gateway/callbacks", async (request, response) => {
  if (process.env.SIMULATOR_ENABLED !== "true") {
    response.status(404).json({ error: "simulator_disabled" });
    return;
  }

  const {
    eventId,
    paymentIntentId,
    outcome,
    gatewayTransactionReference,
    duplicateCount = 1,
    delayMs = 0,
    eventAgeMs = 0,
    parallel = false,
  } = request.body ?? {};
  if (
    typeof eventId !== "string" ||
    typeof paymentIntentId !== "string" ||
    (outcome !== "success" && outcome !== "failure") ||
    typeof gatewayTransactionReference !== "string" ||
    !Number.isInteger(duplicateCount) || duplicateCount < 1 || duplicateCount > 5 ||
    !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000 ||
    !Number.isInteger(eventAgeMs) || eventAgeMs < 0 || eventAgeMs > 86_400_000 ||
    typeof parallel !== "boolean"
  ) {
    response.status(400).json({ error: "invalid_simulator_request" });
    return;
  }

  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    response.status(503).json({ error: "simulator_signature_unavailable" });
    return;
  }

  const callback = {
    eventId,
    paymentIntentId,
    outcome,
    gatewayTransactionReference,
    gatewayCreatedAt: new Date(Date.now() - eventAgeMs).toISOString(),
  };
  const signature = createHmac("sha256", secret).update(JSON.stringify(callback)).digest("hex");

  async function deliverOnce(): Promise<{ statusCode: number; body: unknown }> {
    const result = await fetch(candidateApiUrl + "/payment-callbacks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-signature": signature,
      },
      body: JSON.stringify(callback),
    });
    return { statusCode: result.status, body: await result.json() };
  }

  try {
    let deliveries: Array<{ statusCode: number; body: unknown }>;
    if (parallel) {
      deliveries = await Promise.all(
        Array.from({ length: duplicateCount }, () => deliverOnce()),
      );
    } else {
      deliveries = [];
      for (let attempt = 0; attempt < duplicateCount; attempt += 1) {
        if (attempt > 0 && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        deliveries.push(await deliverOnce());
      }
    }
    if (deliveries.some((delivery) => delivery.statusCode < 200 || delivery.statusCode >= 300)) {
      response.status(502).json({ error: "gateway_delivery_failed", deliveries });
      return;
    }
    response.status(200).json({ deliveries });
  } catch (error) {
    response.status(502).json({
      error: "candidate_api_unavailable",
      message: error instanceof Error ? error.message : "unknown error",
    });
  }
});

app.post("/simulator/gateway/status-query", async (request, response) => {
  if (process.env.SIMULATOR_ENABLED !== "true") {
    response.status(404).json({ error: "simulator_disabled" });
    return;
  }
  const { eventId, paymentIntentId, outcome, gatewayTransactionReference } = request.body ?? {};
  if (
    typeof eventId !== "string" ||
    typeof paymentIntentId !== "string" ||
    (outcome !== "success" && outcome !== "failure") ||
    typeof gatewayTransactionReference !== "string"
  ) {
    response.status(400).json({ error: "invalid_status_query" });
    return;
  }
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    response.status(503).json({ error: "simulator_signature_unavailable" });
    return;
  }
  const resultPayload = {
    eventId,
    paymentIntentId,
    outcome,
    gatewayTransactionReference,
    gatewayCreatedAt: new Date().toISOString(),
  };
  const signature = createHmac("sha256", secret).update(JSON.stringify(resultPayload)).digest("hex");
  try {
    const result = await fetch(candidateApiUrl + "/payment-reconciliations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-signature": signature,
      },
      body: JSON.stringify(resultPayload),
    });
    const body = await result.json();
    response.status(result.ok ? 200 : 502).json(body);
  } catch (error) {
    response.status(502).json({
      error: "candidate_api_unavailable",
      message: error instanceof Error ? error.message : "unknown error",
    });
  }
});
app.listen(port, "0.0.0.0", () => {
  console.log("integration-api listening on port " + port);
});
