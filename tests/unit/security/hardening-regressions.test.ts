import { describe, expect, it } from 'vitest';
import { ScanningSheetStatusSchema } from '@pariksha/contracts';
import { EventUpcasterRegistry } from '@pariksha/event-utils';
import { createLogger } from '@pariksha/observability';
import {
  loadAdmitCardWorkerEnv,
  loadGatewayEnv,
  loadNotificationServiceEnv,
} from '@pariksha/shared-config';
import { createNotificationSimApp } from '../../../backend/simulators/notification-sim/src/app.js';
import { createScanningHubSimApp } from '../../../backend/simulators/scanning-hub/src/app.js';

describe('Security & Reliability Hardening Regressions', () => {
  it('rejects omitted dev-default secrets in production (post-parse env check)', () => {
    expect(() =>
      loadGatewayEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://exam.pariksha.gov.in',
        JWT_PRIVATE_KEY_PEM: 'dummy-priv',
        JWT_PUBLIC_KEY_PEM: 'dummy-pub',
        DATABASE_URL_HEALTH: 'postgresql://svc_health:strong@db:5432/pariksha',
        REDIS_URL: 'redis://:strong@redis:6379',
        RABBITMQ_URL: 'amqp://user:strong@rmq:5672/%2Fpariksha',
        MINIO_ROOT_USER: 'minio_prod',
        MINIO_ROOT_PASSWORD: 'strong_password_value',
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/i);

    expect(() =>
      loadAdmitCardWorkerEnv({
        NODE_ENV: 'production',
        DATABASE_URL_ADMIT_CARD: 'postgresql://svc_card:strong@db:5432/pariksha',
        REDIS_URL: 'redis://:strong@redis:6379',
        RABBITMQ_URL: 'amqp://user:strong@rmq:5672/%2Fpariksha',
        MINIO_ROOT_USER: 'minio_prod',
        MINIO_ROOT_PASSWORD: 'strong_password_value',
      }),
    ).toThrow(/ADMIT_CARD_QR_SECRET/i);
  });

  it('rejects plaintext non-localhost JWKS_URL in production', () => {
    expect(() =>
      loadNotificationServiceEnv({
        NODE_ENV: 'production',
        DATABASE_URL_NOTIFICATION: 'postgresql://svc_notif:strong@db:5432/pariksha',
        RABBITMQ_URL: 'amqp://user:strong@rmq:5672/%2Fpariksha',
        JWKS_URL: 'http://gateway.internal:4000/.well-known/jwks.json',
      }),
    ).toThrow(/HTTPS/i);
  });

  it('blocks future schema versions and non-advancing upcaster cycles', () => {
    const registry = new EventUpcasterRegistry().register('test.event', 1, (env) => env);
    expect(() =>
      registry.upcast(
        {
          eventId: '11111111-1111-4111-8111-111111111111',
          eventType: 'test.event',
          schemaVersion: 3,
          occurredAt: new Date().toISOString(),
          producer: 'test',
          correlationId: 'c1',
          traceId: 't1',
          idempotencyKey: 'k1',
          payload: {},
        },
        2,
      ),
    ).toThrow(/future event version/i);

    expect(() =>
      registry.upcast(
        {
          eventId: '11111111-1111-4111-8111-111111111111',
          eventType: 'test.event',
          schemaVersion: 1,
          occurredAt: new Date().toISOString(),
          producer: 'test',
          correlationId: 'c1',
          traceId: 't1',
          idempotencyKey: 'k1',
          payload: {},
        },
        2,
      ),
    ).toThrow(/must advance/i);
  });

  it('includes REJECTED_INVALID in ScanningSheetStatusSchema contract', () => {
    expect(ScanningSheetStatusSchema.safeParse('REJECTED_INVALID').success).toBe(true);
  });

  it('prevents notification-sim and scanning-hub from starting in production', () => {
    const logger = createLogger('test', 'silent');
    expect(() => createNotificationSimApp({ logger, nodeEnv: 'production' })).toThrow(
      /production/i,
    );
    expect(() => createScanningHubSimApp({ logger, nodeEnv: 'production' })).toThrow(/production/i);
  });
});
