import assert from "node:assert/strict";

const base = process.env.CANDIDATE_API_URL ?? "http://localhost:3001";
const simulator = process.env.SIMULATOR_API_URL ?? "http://localhost:3003";
const total = Number(process.env.OBJECTION_SCENARIO_COUNT ?? 12000);
const seed = process.env.SCENARIO_SEED ?? `refund-${Date.now()}`;
const request = async (path, method, body) => {
  const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  return { response, data };
};
const parallel = async (count, concurrency, task) => {
  const results = new Array(count);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, async () => {
    while (true) {
      const index = next++;
      if (index >= count) return;
      results[index] = await task(index);
    }
  }));
  return results;
};

const { response: applicationResponse, data: application } = await request("/applications", "POST", { candidateId: `objection-scenario-${seed}` });
assert.equal(applicationResponse.status, 200);
const { response: intentResponse, data: intent } = await request(`/applications/${application.applicationId}/payment-intents`, "POST", {});
assert.equal(intentResponse.status, 200);
const captureResponse = await fetch(`${simulator}/simulator/gateway/callbacks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ eventId: `${seed}:exam-fee`, paymentIntentId: intent.paymentIntentId, outcome: "success", gatewayTransactionReference: `${seed}:exam-gateway`, duplicateCount: 1 }) });
assert.equal(captureResponse.status, 200, await captureResponse.text());

const objections = await parallel(total, 80, async (index) => {
  const idempotencyKey = `${seed}:objection:${index}`;
  const { response, data } = await request(`/applications/${application.applicationId}/objections`, "POST", { questionId: `shift-${index % 6}:question-${index % 150}`, idempotencyKey });
  assert.ok(response.status === 201 || response.status === 200, JSON.stringify(data));
  assert.equal(data.paymentStatus, "paid");
  assert.equal(data.amountPaisa, 10000);
  return { ...data, idempotencyKey, index };
});
for (const item of objections.slice(0, 20)) {
  const { response, data } = await request(`/applications/${application.applicationId}/objections`, "POST", { questionId: item.questionId, idempotencyKey: item.idempotencyKey });
  assert.equal(response.status, 200);
  assert.equal(data.objectionId, item.objectionId);
  assert.equal(data.reused, true);
}

const upheld = objections.filter((item) => item.index % 3 === 0);
await parallel(total, 80, async (index) => {
  const item = objections[index];
  const outcome = item.index % 3 === 0 ? "upheld" : "rejected";
  const reason = outcome === "upheld" ? "evidence confirms an answer-key error" : "review confirms the provisional answer";
  const { response, data } = await request(`/objections/${item.objectionId}/decision`, "POST", { outcome, reason });
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.status, outcome);
  if (outcome === "upheld") assert.equal(data.refund.amountPaisa, 10000);
});
for (const item of upheld.slice(0, 20)) {
  const { response, data } = await request(`/objections/${item.objectionId}/decision`, "POST", { outcome: "upheld", reason: "evidence confirms an answer-key error" });
  assert.equal(response.status, 200);
  assert.equal(data.reused, true);
  assert.equal(data.refund.idempotencyKey, `objection-refund:${item.objectionId}`);
}
const conflict = await request(`/objections/${upheld[0].objectionId}/decision`, "POST", { outcome: "rejected", reason: "conflicting retry" });
assert.equal(conflict.response.status, 409);
const { response: summaryResponse, data: summary } = await request(`/applications/${application.applicationId}/objections/summary`, "GET");
assert.equal(summaryResponse.status, 200);
assert.equal(summary.objectionCount, total);
assert.equal(summary.paidCount, total);
assert.equal(summary.refundCount, upheld.length);
assert.equal(summary.amountChargedPaisa, total * 10000);
assert.equal(summary.amountRefundedPaisa, upheld.length * 10000);
console.log(JSON.stringify({ status: "passed", seed, objectionCount: total, upheldCount: upheld.length, refundCount: summary.refundCount, amountRefundedPaisa: summary.amountRefundedPaisa }));
