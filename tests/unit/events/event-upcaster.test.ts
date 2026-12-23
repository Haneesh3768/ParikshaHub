import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@pariksha/contracts';
import { EventUpcasterRegistry } from '@pariksha/event-utils';

describe('event-utils — EventUpcasterRegistry', () => {
  it('chains v1 -> v2 -> v3 upcasts while preserving envelope tracing metadata', () => {
    const registry = new EventUpcasterRegistry()
      .register('result.published', 1, (env) => ({
        ...env,
        schemaVersion: 2,
        payload: {
          ...env.payload,
          revisionNumber: 1,
        },
      }))
      .register('result.published', 2, (env) => ({
        ...env,
        schemaVersion: 3,
        payload: {
          ...env.payload,
          affectedDepartmentIds: ['dept-01'],
        },
      }));

    const v1Event: EventEnvelope = {
      eventId: crypto.randomUUID(),
      eventType: 'result.published',
      schemaVersion: 1,
      occurredAt: '2026-12-22T12:00:00.000Z',
      producer: 'result-service',
      correlationId: 'corr-123',
      traceId: 'trace-456',
      idempotencyKey: 'res:1',
      payload: { batchId: 'b1' },
    };

    const upcasted = registry.upcast(v1Event, 3);
    expect(upcasted.schemaVersion).toBe(3);
    expect(upcasted.eventId).toBe(v1Event.eventId);
    expect(upcasted.correlationId).toBe('corr-123');
    expect(upcasted.traceId).toBe('trace-456');
    expect(upcasted.payload).toEqual({
      batchId: 'b1',
      revisionNumber: 1,
      affectedDepartmentIds: ['dept-01'],
    });
  });

  it('throws explicitly if an upcaster step is missing', () => {
    const registry = new EventUpcasterRegistry();
    const v1Event: EventEnvelope = {
      eventId: crypto.randomUUID(),
      eventType: 'allocation.assigned',
      schemaVersion: 1,
      occurredAt: '2026-12-22T12:00:00.000Z',
      producer: 'examination-service',
      correlationId: 'corr-1',
      traceId: 'trace-1',
      idempotencyKey: 'alloc:1',
      payload: {},
    };

    expect(() => registry.upcast(v1Event, 2)).toThrow(/Missing event upcaster/);
  });
});
