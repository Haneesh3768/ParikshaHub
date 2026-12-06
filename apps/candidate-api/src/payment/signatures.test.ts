import assert from "node:assert/strict";
import test from "node:test";
import { signGatewayCallback, verifyGatewayCallback } from "./signatures.js";

test("gateway callback signature verifies and rejects tampering", () => {
  const payload = { eventId: "evt-1", outcome: "success" };
  const signature = signGatewayCallback(payload, "test-secret");
  assert.equal(verifyGatewayCallback(payload, signature, "test-secret"), true);
  assert.equal(verifyGatewayCallback({ ...payload, outcome: "failure" }, signature, "test-secret"), false);
  assert.equal(verifyGatewayCallback(payload, undefined, "test-secret"), false);
});