import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const candidateUrl = process.env.CANDIDATE_API_URL ?? "http://localhost:3001";
const simulatorUrl = process.env.SIMULATOR_API_URL ?? "http://localhost:3003";
const args = process.argv.slice(2);
const seedIndex = args.indexOf("--seed");
const seed = seedIndex >= 0 ? args[seedIndex + 1] : "demo";

async function request(url, method, body) {
  const response = await fetch(url, {
    method: method ?? "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error("HTTP " + response.status + " from " + url + ": " + JSON.stringify(data));
  }
  return data;
}

async function waitForHealth(baseUrl) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(baseUrl + "/healthz");
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Service did not become healthy: " + baseUrl);
}

function sql(query) {
  return execFileSync("docker", [
    "compose", "exec", "-T", "postgres",
    "psql", "-U", "pariksha", "-d", "parikshahub", "-Atc", query,
  ], { encoding: "utf8" }).trim();
}

await Promise.all([waitForHealth(candidateUrl), waitForHealth(simulatorUrl)]);

const application = await request(candidateUrl + "/applications", "POST", {
  candidateId: "scenario-payment-" + seed,
});
const firstIntent = await request(
  candidateUrl + "/applications/" + application.applicationId + "/payment-intents",
  "POST",
  {},
);
const retryIntent = await request(
  candidateUrl + "/applications/" + application.applicationId + "/payment-intents",
  "POST",
  {},
);
assert.equal(firstIntent.paymentIntentId, retryIntent.paymentIntentId, "one intent per application");

const unsignedCallback = await fetch(candidateUrl + "/payment-callbacks", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ eventId: "unsigned", paymentIntentId: firstIntent.paymentIntentId }),
});
assert.equal(unsignedCallback.status, 401, "unsigned callbacks must be rejected");

const beforeTimeout = await request(candidateUrl + "/applications/" + application.applicationId + "/payment");
const timeout = await request(simulatorUrl + "/simulator/gateway/timeouts", "POST", {
  paymentIntentId: firstIntent.paymentIntentId,
});
assert.equal(timeout.gatewayResponse, "timeout");
const afterTimeout = await request(candidateUrl + "/applications/" + application.applicationId + "/payment");
assert.equal(afterTimeout.status, beforeTimeout.status, "timeout must not settle payment");

const eventId = "scenario-payment-success-" + seed;
const transactionReference = "gateway-transaction-" + seed;
const delivery = await request(simulatorUrl + "/simulator/gateway/callbacks", "POST", {
  eventId,
  paymentIntentId: firstIntent.paymentIntentId,
  outcome: "success",
  gatewayTransactionReference: transactionReference,
  duplicateCount: 2,
  delayMs: 25,
  eventAgeMs: 3_600_000,
  parallel: true,
});
assert.equal(delivery.deliveries.length, 2);
assert.ok(delivery.deliveries.some((item) => item.body.kind === "duplicate"));

const reconciliation = await request(simulatorUrl + "/simulator/gateway/status-query", "POST", {
  eventId: "scenario-payment-status-" + seed,
  paymentIntentId: firstIntent.paymentIntentId,
  outcome: "failure",
  gatewayTransactionReference: transactionReference,
});
assert.ok(reconciliation.reconciliation === "disagreement_ignored" || reconciliation.kind === "duplicate");

const finalPayment = await request(candidateUrl + "/applications/" + application.applicationId + "/payment");
assert.equal(finalPayment.status, "paid");

const intentCount = Number(sql(
  "select count(*) from payment_intents where application_id = '" + application.applicationId + "'",
));
const callbackCount = Number(sql(
  "select count(*) from processed_gateway_events where payment_intent_id = '" +
    firstIntent.paymentIntentId + "' and event_id = '" + eventId + "'",
));
const paidOutboxCount = Number(sql(
  "select count(*) from outbox_events where event_type = 'payment.paid' and payload->>'paymentIntentId' = '" +
    firstIntent.paymentIntentId + "'",
));
const reconciliationCount = Number(sql(
  "select count(*) from payment_reconciliation_checks where payment_intent_id = '" +
    firstIntent.paymentIntentId + "' and event_id = 'scenario-payment-status-" + seed +
    "' and resolution = 'disagreement_ignored'",
));
const lateEventCount = Number(sql(
  "select count(*) from processed_gateway_events where payment_intent_id = '" +
    firstIntent.paymentIntentId + "' and event_id = '" + eventId +
    "' and gateway_created_at <= now() - interval '1 hour'",
));

assert.equal(intentCount, 1, "one intent per application");
assert.equal(callbackCount, 1, "duplicate callback stored once");
assert.equal(paidOutboxCount, 1, "paid event written once");
assert.equal(reconciliationCount, 1, "gateway/local disagreement must be audited");
assert.equal(lateEventCount, 1, "gateway callback carries a one-hour-old timestamp");

console.log(JSON.stringify({
  scenario: "payment-timeout-duplicate-late-callback",
  seed,
  result: "passed",
  paymentIntentId: firstIntent.paymentIntentId,
  deliveries: delivery.deliveries.map((item) => item.body.kind),
  intentCount,
  callbackCount,
  paidOutboxCount,
  reconciliationCount,
  lateEventCount,
}, null, 2));