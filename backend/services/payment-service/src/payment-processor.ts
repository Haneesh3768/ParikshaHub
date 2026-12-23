import crypto from 'node:crypto';
import { EVENT_TYPES } from '@pariksha/contracts';
import type { Clock } from '@pariksha/shared-config';
import { Prisma, type PrismaClient } from './generated/prisma/index.js';
import type { ApplicationQueryPort, PaymentGatewayPort } from './ports.js';

export interface InitiatePaymentResult {
  httpStatus: number;
  paymentIntent: {
    id: string;
    applicationId: string;
    candidateId: string;
    purpose: string;
    referenceId: string;
    amountPaise: number;
    status: string;
    idempotencyKey: string;
    gatewayOrderId: string | null;
    paidAt: Date | null;
  };
  idempotentReplay: boolean;
  message: string;
}

export interface CallbackOutcomeResult {
  accepted: boolean;
  outcomeState:
    | 'TRANSITIONED_SUCCEEDED'
    | 'TRANSITIONED_FAILED'
    | 'DUPLICATE_TX_IGNORED'
    | 'ALREADY_SUCCEEDED_IDEMPOTENT'
    | 'INTENT_NOT_FOUND'
    | 'AMOUNT_MISMATCH';
}

export class PaymentDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function verifyGatewaySignature(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export class PaymentProcessor {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: PaymentGatewayPort,
    private readonly appQuery: ApplicationQueryPort,
    private readonly callbackUrl: string,
    private readonly clock: Clock,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async initiateApplicationPayment(input: {
    applicationId: string;
    candidateId: string;
    actorId: string;
    actorRole: string;
    idempotencyKey?: string;
    correlationId: string;
    traceId: string;
  }): Promise<InitiatePaymentResult> {
    const appInfo = await this.appQuery.getApplication(input.applicationId);
    if (!appInfo) {
      throw new PaymentDomainError(404, 'APPLICATION_NOT_FOUND', 'Application does not exist.');
    }
    if (appInfo.candidateId !== input.candidateId) {
      throw new PaymentDomainError(
        403,
        'CANDIDATE_ISOLATION_VIOLATION',
        'Application does not belong to this candidate.',
      );
    }
    if (appInfo.calculatedFeePaise === 0 || appInfo.status === 'PAYMENT_CONFIRMED') {
      throw new PaymentDomainError(
        409,
        'PAYMENT_NOT_REQUIRED',
        'Application fee is already settled or waived.',
      );
    }

    const idemKey = input.idempotencyKey ?? `app-fee:${input.applicationId}`;

    // Fast path: check existing idempotencyKey or active payment for this application
    const existingByKey = await this.prisma.paymentIntent.findUnique({
      where: { idempotencyKey: idemKey },
    });
    if (existingByKey) {
      return {
        httpStatus: 200,
        paymentIntent: existingByKey,
        idempotentReplay: true,
        message: 'Returned existing payment intent for idempotencyKey.',
      };
    }

    const existingActive = await this.prisma.paymentIntent.findFirst({
      where: {
        purpose: 'APPLICATION_FEE',
        referenceId: input.applicationId,
        status: { in: ['INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED'] },
      },
    });
    if (existingActive) {
      return {
        httpStatus: 200,
        paymentIntent: existingActive,
        idempotentReplay: true,
        message: 'Active or completed payment already exists for this application.',
      };
    }

    const intentId = crypto.randomUUID();
    const now = this.clock.now();

    let createdIntent;
    try {
      createdIntent = await this.prisma.$transaction(async (tx) => {
        const intent = await tx.paymentIntent.create({
          data: {
            id: intentId,
            applicationId: input.applicationId,
            candidateId: input.candidateId,
            purpose: 'APPLICATION_FEE',
            referenceId: input.applicationId,
            amountPaise: appInfo.calculatedFeePaise,
            currency: 'INR',
            status: 'INITIATED',
            idempotencyKey: idemKey,
            createdAt: now,
          },
        });

        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intentId,
            eventType: 'INITIATE_REQ',
            rawPayload: {
              applicationId: input.applicationId,
              amountPaise: appInfo.calculatedFeePaise,
            },
            receivedAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: input.actorId,
            actorRole: input.actorRole,
            action: 'PAYMENT_INITIATED',
            targetType: 'PaymentIntent',
            targetId: intentId,
            afterDigest: {
              applicationId: input.applicationId,
              amountPaise: appInfo.calculatedFeePaise,
              idempotencyKey: idemKey,
            },
            correlationId: input.correlationId,
            traceId: input.traceId,
            occurredAt: now,
          },
        });

        return intent;
      });
    } catch (err) {
      // Handle concurrent race where another request won the partial unique index uq_active_payment_per_ref
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const raced = await this.prisma.paymentIntent.findFirst({
          where: {
            OR: [
              { idempotencyKey: idemKey },
              {
                purpose: 'APPLICATION_FEE',
                referenceId: input.applicationId,
                status: { in: ['INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED'] },
              },
            ],
          },
        });
        if (raced) {
          return {
            httpStatus: 200,
            paymentIntent: raced,
            idempotentReplay: true,
            message: 'Concurrent duplicate initiation safely collapsed to existing intent.',
          };
        }
      }
      throw err;
    }

    // Call external gateway outside DB transaction (never hold Postgres locks over network calls)
    const gwResult = await this.gateway.createOrder({
      merchantOrderId: createdIntent.id,
      idempotencyKey: idemKey,
      amountPaise: createdIntent.amountPaise,
      currency: createdIntent.currency,
      callbackUrl: this.callbackUrl,
    });

    if (gwResult.outcome === 'CREATED') {
      const updated = await this.prisma.$transaction(async (tx) => {
        // Guard against fast callback already transitioning status before createOrder response returned
        const current = await tx.paymentIntent.findUnique({ where: { id: createdIntent.id } });
        if (current?.status === 'SUCCEEDED') {
          return current;
        }
        const next = await tx.paymentIntent.update({
          where: { id: createdIntent.id },
          data: {
            status: 'PENDING_GATEWAY',
            gatewayOrderId: gwResult.gatewayOrderId,
          },
        });
        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: createdIntent.id,
            eventType: 'INITIATE_ACK',
            rawPayload: { gatewayOrderId: gwResult.gatewayOrderId },
            receivedAt: this.clock.now(),
          },
        });
        return next;
      });
      return {
        httpStatus: 201,
        paymentIntent: updated,
        idempotentReplay: false,
        message: 'Payment initiated with gateway; awaiting confirmation callback.',
      };
    }

    if (gwResult.outcome === 'TIMEOUT') {
      const updated = await this.prisma.$transaction(async (tx) => {
        const current = await tx.paymentIntent.findUnique({ where: { id: createdIntent.id } });
        if (current?.status === 'SUCCEEDED') {
          return current;
        }
        const next = await tx.paymentIntent.update({
          where: { id: createdIntent.id },
          data: { status: 'PENDING_GATEWAY' },
        });
        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: createdIntent.id,
            eventType: 'INITIATE_TIMEOUT',
            rawPayload: { error: gwResult.error ?? 'Gateway timeout' },
            receivedAt: this.clock.now(),
          },
        });
        return next;
      });
      return {
        httpStatus: 202,
        paymentIntent: updated,
        idempotentReplay: false,
        message:
          'Gateway request timed out; payment kept in PENDING_GATEWAY for callback or reconciliation.',
      };
    }

    // Genuine 503 outage before order creation -> mark FAILED so candidate can retry later
    const failed = await this.prisma.$transaction(async (tx) => {
      const next = await tx.paymentIntent.update({
        where: { id: createdIntent.id },
        data: { status: 'FAILED' },
      });
      await tx.paymentTransaction.create({
        data: {
          id: crypto.randomUUID(),
          paymentIntentId: createdIntent.id,
          eventType: 'INITIATE_OUTAGE',
          rawPayload: { error: gwResult.error ?? 'Gateway unavailable' },
          receivedAt: this.clock.now(),
        },
      });
      return next;
    });

    return {
      httpStatus: 503,
      paymentIntent: failed,
      idempotentReplay: false,
      message: 'Payment gateway unavailable; intent marked FAILED and safe to retry.',
    };
  }

  /**
   * Processes gateway webhook or active reconciliation outcome inside a pessimistic
   * FOR UPDATE transaction. Guarantees monotonic state progression and exact-once outbox emission.
   */
  async applyGatewayOutcome(input: {
    merchantOrderId: string;
    gatewayOrderId: string;
    gatewayTxId: string;
    amountPaise: number;
    outcome: 'SUCCEEDED' | 'FAILED';
    source: 'WEBHOOK' | 'RECONCILE';
    rawPayload: Record<string, unknown>;
    correlationId: string;
    traceId: string;
  }): Promise<CallbackOutcomeResult> {
    const now = this.clock.now();

    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          application_id: string;
          candidate_id: string;
          purpose: string;
          reference_id: string;
          amount_paise: number;
          status: string;
        }>
      >`
        SELECT id, application_id, candidate_id, purpose, reference_id, amount_paise, status
        FROM payment_intents
        WHERE id = ${input.merchantOrderId}::uuid
        FOR UPDATE
      `;

      const intent = locked[0];
      if (!intent) {
        return { accepted: false, outcomeState: 'INTENT_NOT_FOUND' as const };
      }

      if (intent.amount_paise !== input.amountPaise) {
        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intent.id,
            eventType: `${input.source}_AMOUNT_MISMATCH`,
            rawPayload: input.rawPayload as Prisma.InputJsonValue,
            receivedAt: now,
          },
        });
        return { accepted: false, outcomeState: 'AMOUNT_MISMATCH' as const };
      }

      // Check duplicate gatewayTxId first
      const existingTx = await tx.paymentTransaction.findUnique({
        where: { gatewayTxId: input.gatewayTxId },
        select: { id: true },
      });
      if (existingTx) {
        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intent.id,
            eventType: 'DUPLICATE_CALLBACK_IGNORED',
            rawPayload: {
              duplicateOfGatewayTxId: input.gatewayTxId,
              outcome: input.outcome,
            },
            receivedAt: now,
          },
        });
        return { accepted: true, outcomeState: 'DUPLICATE_TX_IGNORED' as const };
      }

      // Monotonic state guard: once SUCCEEDED, never regress to FAILED or emit duplicate payment.succeeded
      if (intent.status === 'SUCCEEDED' || intent.status === 'REFUNDED') {
        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intent.id,
            gatewayTxId: input.gatewayTxId,
            eventType: `${input.source}_IGNORED_ALREADY_SUCCEEDED`,
            rawPayload: input.rawPayload as Prisma.InputJsonValue,
            receivedAt: now,
          },
        });
        return { accepted: true, outcomeState: 'ALREADY_SUCCEEDED_IDEMPOTENT' as const };
      }

      if (input.outcome === 'SUCCEEDED') {
        await tx.paymentIntent.update({
          where: { id: intent.id },
          data: {
            status: 'SUCCEEDED',
            gatewayOrderId: input.gatewayOrderId,
            paidAt: now,
          },
        });

        await tx.paymentTransaction.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intent.id,
            gatewayTxId: input.gatewayTxId,
            eventType: `${input.source}_SUCCESS`,
            rawPayload: input.rawPayload as Prisma.InputJsonValue,
            receivedAt: now,
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: crypto.randomUUID(),
            aggregateType: 'PaymentIntent',
            aggregateId: intent.id,
            eventType: EVENT_TYPES.PAYMENT_SUCCEEDED,
            schemaVersion: 1,
            idempotencyKey: `pay:${intent.id}`,
            correlationId: input.correlationId,
            traceId: input.traceId,
            producer: 'payment-service',
            payload: {
              paymentIntentId: intent.id,
              applicationId: intent.application_id,
              candidateId: intent.candidate_id,
              purpose: intent.purpose,
              referenceId: intent.reference_id,
              amountPaise: intent.amount_paise,
              gatewayOrderId: input.gatewayOrderId,
              gatewayTxId: input.gatewayTxId,
              paidAt: now.toISOString(),
            },
            createdAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: 'payment-gateway',
            actorRole: 'EXTERNAL_WEBHOOK',
            action: 'PAYMENT_SUCCEEDED',
            targetType: 'PaymentIntent',
            targetId: intent.id,
            beforeDigest: { status: intent.status },
            afterDigest: { status: 'SUCCEEDED', gatewayTxId: input.gatewayTxId },
            correlationId: input.correlationId,
            traceId: input.traceId,
            occurredAt: now,
          },
        });

        return { accepted: true, outcomeState: 'TRANSITIONED_SUCCEEDED' as const };
      }

      // Outcome is FAILED (only valid if not already SUCCEEDED)
      await tx.paymentIntent.update({
        where: { id: intent.id },
        data: {
          status: 'FAILED',
          gatewayOrderId: input.gatewayOrderId,
        },
      });

      await tx.paymentTransaction.create({
        data: {
          id: crypto.randomUUID(),
          paymentIntentId: intent.id,
          gatewayTxId: input.gatewayTxId,
          eventType: `${input.source}_FAILED`,
          rawPayload: input.rawPayload as Prisma.InputJsonValue,
          receivedAt: now,
        },
      });

      return { accepted: true, outcomeState: 'TRANSITIONED_FAILED' as const };
    });

    if (result.outcomeState === 'TRANSITIONED_SUCCEEDED') {
      this.onOutboxQueued?.();
    }

    return result;
  }

  async reconcilePaymentIntent(
    intentId: string,
    trace: { correlationId: string; traceId: string },
  ): Promise<{ reconciled: boolean; outcomeState: string }> {
    const intent = await this.prisma.paymentIntent.findUnique({ where: { id: intentId } });
    if (!intent) {
      throw new PaymentDomainError(404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found.');
    }
    if (intent.status === 'SUCCEEDED' || intent.status === 'REFUNDED') {
      return { reconciled: false, outcomeState: 'ALREADY_SUCCEEDED_IDEMPOTENT' };
    }

    const gwStatus = await this.gateway.queryOrderStatus(intent.id);
    if (gwStatus.outage) {
      throw new PaymentDomainError(
        503,
        'GATEWAY_OUTAGE',
        'Gateway unavailable during reconciliation.',
      );
    }
    if (!gwStatus.found || !gwStatus.gatewayOrderId || !gwStatus.gatewayTxId || !gwStatus.status) {
      return { reconciled: false, outcomeState: 'NOT_FOUND_AT_GATEWAY' };
    }

    const outcome = await this.applyGatewayOutcome({
      merchantOrderId: intent.id,
      gatewayOrderId: gwStatus.gatewayOrderId,
      gatewayTxId: gwStatus.gatewayTxId,
      amountPaise: gwStatus.amountPaise ?? intent.amountPaise,
      outcome: gwStatus.status,
      source: 'RECONCILE',
      rawPayload: { ...gwStatus, reconciledAt: this.clock.now().toISOString() },
      correlationId: trace.correlationId,
      traceId: trace.traceId,
    });

    return { reconciled: true, outcomeState: outcome.outcomeState };
  }

  /**
   * Idempotent exact-once refund processor for upheld objections (Scenario 9 invariant).
   */
  async processRefundOnce(input: {
    paymentIntentId: string;
    referenceId: string;
    amountPaise: number;
    actorId: string;
    actorRole: string;
    correlationId: string;
    traceId: string;
  }) {
    const refundIdemKey = `refund:${input.referenceId}`;
    const existing = await this.prisma.refund.findUnique({
      where: { idempotencyKey: refundIdemKey },
    });
    if (existing && existing.status !== 'FAILED') {
      return { refund: existing, idempotentReplay: true };
    }

    const intent = await this.prisma.paymentIntent.findUnique({
      where: { id: input.paymentIntentId },
    });
    if (!intent || intent.status !== 'SUCCEEDED' || !intent.gatewayOrderId) {
      throw new PaymentDomainError(
        409,
        'REFUND_INELIGIBLE',
        'Original payment intent is not in SUCCEEDED state.',
      );
    }

    let refundRow;
    try {
      refundRow = await this.prisma.$transaction(async (tx) => {
        // Serialize refund reservations per payment so concurrent objections cannot
        // reserve more than the captured amount.
        await tx.$queryRaw`SELECT id FROM payment.payment_intents WHERE id = ${intent.id}::uuid FOR UPDATE`;
        const refundTotals = await tx.refund.aggregate({
          where: { paymentIntentId: intent.id, status: { in: ['PENDING', 'SUCCEEDED'] } },
          _sum: { amountPaise: true },
        });
        const alreadyReserved = refundTotals._sum.amountPaise ?? 0;
        if (input.amountPaise <= 0 || alreadyReserved + input.amountPaise > intent.amountPaise) {
          throw new PaymentDomainError(
            409,
            'REFUND_AMOUNT_EXCEEDS_CAPTURE',
            'Refund amount exceeds the remaining captured payment balance.',
          );
        }
        if (existing) {
          return tx.refund.update({
            where: { id: existing.id },
            data: { status: 'PENDING', amountPaise: input.amountPaise },
          });
        }
        return tx.refund.create({
          data: {
            id: crypto.randomUUID(),
            paymentIntentId: intent.id,
            referenceId: input.referenceId,
            amountPaise: input.amountPaise,
            status: 'PENDING',
            idempotencyKey: refundIdemKey,
            createdAt: this.clock.now(),
          },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const raced = await this.prisma.refund.findUnique({
            where: { idempotencyKey: refundIdemKey },
          });
          if (raced && raced.status !== 'PENDING') {
            return { refund: raced, idempotentReplay: true };
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const raced = await this.prisma.refund.findUnique({
          where: { idempotencyKey: refundIdemKey },
        });
        if (raced) return { refund: raced, idempotentReplay: true };
      }
      throw err;
    }

    if (!refundRow) {
      throw new Error('Refund row was not persisted.');
    }

    const gwRes = await this.gateway.refundOrder({
      gatewayOrderId: intent.gatewayOrderId,
      refundIdempotencyKey: refundIdemKey,
      amountPaise: input.amountPaise,
    });

    if (gwRes.outcome !== 'SUCCEEDED') {
      const failed = await this.prisma.refund.update({
        where: { id: refundRow.id },
        data: { status: 'FAILED' },
      });
      return { refund: failed, idempotentReplay: false };
    }

    const completed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.refund.update({
        where: { id: refundRow.id },
        data: {
          status: 'SUCCEEDED',
          gatewayRefundId: gwRes.gatewayRefundId,
          completedAt: this.clock.now(),
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: input.actorId,
          actorRole: input.actorRole,
          action: 'REFUND_SUCCEEDED',
          targetType: 'Refund',
          targetId: updated.id,
          afterDigest: {
            referenceId: input.referenceId,
            amountPaise: input.amountPaise,
            gatewayRefundId: gwRes.gatewayRefundId,
          },
          correlationId: input.correlationId,
          traceId: input.traceId,
          occurredAt: this.clock.now(),
        },
      });

      await tx.outboxEvent.create({
        data: {
          id: crypto.randomUUID(),
          aggregateType: 'Refund',
          aggregateId: updated.id,
          eventType: EVENT_TYPES.PAYMENT_REFUNDED,
          schemaVersion: 1,
          idempotencyKey: `payment-refund:${updated.id}`,
          correlationId: input.correlationId,
          traceId: input.traceId,
          producer: 'payment-service',
          payload: {
            refundId: updated.id,
            paymentIntentId: intent.id,
            applicationId: intent.applicationId,
            candidateId: intent.candidateId,
            purpose: intent.purpose,
            referenceId: input.referenceId,
            amountPaise: input.amountPaise,
            gatewayRefundId: gwRes.gatewayRefundId,
          },
          createdAt: this.clock.now(),
        },
      });

      return updated;
    });

    this.onOutboxQueued?.();

    return { refund: completed, idempotentReplay: false };
  }
}
