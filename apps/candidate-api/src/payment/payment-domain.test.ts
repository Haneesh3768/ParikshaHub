import assert from "node:assert/strict";
import test from "node:test";
import { decidePaymentTransition } from "./payment-domain.js";

test("success changes a pending payment to paid", () => {
  assert.deepEqual(decidePaymentTransition("pending", null, "success", "txn-1"), {
    kind: "changed", status: "paid", gatewayTransactionReference: "txn-1",
  });
});

test("late success corrects a prior failed status", () => {
  assert.deepEqual(decidePaymentTransition("failed", "txn-1", "success", "txn-1"), {
    kind: "changed", status: "paid", gatewayTransactionReference: "txn-1",
  });
});

test("late failure cannot downgrade a paid payment", () => {
  assert.deepEqual(decidePaymentTransition("paid", "txn-1", "failure", "txn-1"), {
    kind: "unchanged", status: "paid", gatewayTransactionReference: "txn-1",
  });
});

test("a different transaction reference is a conflict", () => {
  assert.deepEqual(decidePaymentTransition("pending", "txn-1", "success", "txn-2"), {
    kind: "conflict", reason: "transaction_reference_mismatch",
  });
});