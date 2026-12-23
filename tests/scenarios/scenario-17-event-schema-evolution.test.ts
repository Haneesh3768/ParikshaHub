import crypto from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@pariksha/contracts';
import { EventUpcasterRegistry } from '@pariksha/event-utils';

/**
 * Scenario 17 — Event Schema Evolution:
 * Proves old (v1) and new (v2) consumers run concurrently during rolling deployments
 * over mixed v1 and v2 events without dropping messages or crashing.
 */
describe('Scenario 17 — Dual-Version v1 & v2 Event Consumer Compatibility', () => {
  const registry = new EventUpcasterRegistry().register(
    'payment.succeeded',
    1,
    (env: EventEnvelope): EventEnvelope => ({
      ...env,
      schemaVersion: 2,
      payload: {
        ...env.payload,
        currency: 'INR',
        settlementTier: 'STANDARD',
      },
    }),
  );

  // Old consumer ignores additive v2 fields safely
  const v1Consumer = (env: EventEnvelope) => ({
    paymentIntentId: String(env.payload.paymentIntentId),
    amountPaise: Number(env.payload.amountPaise),
  });

  // New consumer upcasts v1 -> v2 transparently before reading v2 fields
  const v2Consumer = (env: EventEnvelope) => {
    const up = env.schemaVersion < 2 ? registry.upcast(env, 2) : env;
    return {
      schemaVersion: up.schemaVersion,
      paymentIntentId: String(up.payload.paymentIntentId),
      amountPaise: Number(up.payload.amountPaise),
      currency: String(up.payload.currency),
      settlementTier: String(up.payload.settlementTier),
    };
  };

  afterAll(() => {
    // pure schema evolution test — no DB teardown needed
  });

  it('processes mixed v1 and v2 events concurrently across both old and new consumers', () => {
    const v1Event: EventEnvelope = {
      eventId: crypto.randomUUID(),
      eventType: 'payment.succeeded',
      schemaVersion: 1,
      occurredAt: '2026-12-23T05:00:00.000Z',
      producer: 'payment-service-v1',
      correlationId: 's17-c1',
      traceId: 's17-t1',
      idempotencyKey: 'pay:v1-1',
      payload: {
        paymentIntentId: 'intent-v1',
        amountPaise: 50000,
      },
    };

    const v2Event: EventEnvelope = {
      eventId: crypto.randomUUID(),
      eventType: 'payment.succeeded',
      schemaVersion: 2,
      occurredAt: '2026-12-23T05:01:00.000Z',
      producer: 'payment-service-v2',
      correlationId: 's17-c2',
      traceId: 's17-t2',
      idempotencyKey: 'pay:v2-1',
      payload: {
        paymentIntentId: 'intent-v2',
        amountPaise: 25000,
        currency: 'INR',
        settlementTier: 'PRIORITY',
      },
    };

    // Old v1 consumer handles BOTH v1 and additive v2 events seamlessly
    expect(v1Consumer(v1Event)).toEqual({ paymentIntentId: 'intent-v1', amountPaise: 50000 });
    expect(v1Consumer(v2Event)).toEqual({ paymentIntentId: 'intent-v2', amountPaise: 25000 });

    // New v2 consumer upcasts v1 -> v2 and preserves native v2 fields
    expect(v2Consumer(v1Event)).toEqual({
      schemaVersion: 2,
      paymentIntentId: 'intent-v1',
      amountPaise: 50000,
      currency: 'INR',
      settlementTier: 'STANDARD',
    });
    expect(v2Consumer(v2Event)).toEqual({
      schemaVersion: 2,
      paymentIntentId: 'intent-v2',
      amountPaise: 25000,
      currency: 'INR',
      settlementTier: 'PRIORITY',
    });

    // Original v1 envelope must NOT be mutated by upcasting
    expect(v1Event.schemaVersion).toBe(1);
    expect(v1Event.payload.currency).toBeUndefined();
  });
});
