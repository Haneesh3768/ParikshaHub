export type PaymentStatus = "pending" | "paid" | "failed";
export type GatewayOutcome = "success" | "failure";

export type PaymentTransition =
  | { kind: "changed"; status: PaymentStatus; gatewayTransactionReference: string }
  | { kind: "unchanged"; status: PaymentStatus; gatewayTransactionReference: string }
  | { kind: "conflict"; reason: "transaction_reference_mismatch" };

export function decidePaymentTransition(
  currentStatus: PaymentStatus,
  currentReference: string | null,
  incomingOutcome: GatewayOutcome,
  incomingReference: string,
): PaymentTransition {
  if (currentReference !== null && currentReference !== incomingReference) {
    return { kind: "conflict", reason: "transaction_reference_mismatch" };
  }
  if (currentStatus === "paid") {
    return {
      kind: "unchanged",
      status: "paid",
      gatewayTransactionReference: currentReference ?? incomingReference,
    };
  }

  const nextStatus: PaymentStatus = incomingOutcome === "success" ? "paid" : "failed";
  if (nextStatus === currentStatus) {
    return {
      kind: "unchanged",
      status: currentStatus,
      gatewayTransactionReference: currentReference ?? incomingReference,
    };
  }
  return {
    kind: "changed",
    status: nextStatus,
    gatewayTransactionReference: incomingReference,
  };
}