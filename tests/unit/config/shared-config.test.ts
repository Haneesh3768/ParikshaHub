import { describe, expect, it } from 'vitest';
import { InjectableClock, getScaleProfile, loadGatewayEnv } from '@pariksha/shared-config';

describe('shared-config', () => {
  it('supports deterministic time travel with InjectableClock', () => {
    const clock = new InjectableClock('2026-12-22T10:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-22T10:00:00.000Z');

    clock.advanceByMinutes(30);
    expect(clock.now().toISOString()).toBe('2026-12-22T10:30:00.000Z');

    clock.advanceBySeconds(15);
    expect(clock.now().toISOString()).toBe('2026-12-22T10:30:15.000Z');

    expect(() => clock.advanceByMs(-1)).toThrow(/non-negative/);
  });

  it('returns exact FULL scale numbers matching board requirements', () => {
    const full = getScaleProfile('FULL');
    expect(full.candidateCount).toBe(900_000);
    expect(full.centreCount).toBe(450);
    expect(full.districtCount).toBe(30);
    expect(full.shiftCount).toBe(3);
    expect(full.questionsPerShift).toBe(150);
    expect(full.departmentCount).toBe(40);
  });

  it('rejects ENABLE_DEV_AUTH=true or missing RS256 keys in production', () => {
    expect(() =>
      loadGatewayEnv({
        NODE_ENV: 'production',
        ENABLE_DEV_AUTH: 'true',
        DATABASE_URL_HEALTH: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        RABBITMQ_URL: 'amqp://localhost:5672',
        MINIO_ROOT_USER: 'minio',
        MINIO_ROOT_PASSWORD: 'secret',
      }),
    ).toThrow(/ENABLE_DEV_AUTH/);

    expect(() =>
      loadGatewayEnv({
        NODE_ENV: 'production',
        ENABLE_DEV_AUTH: 'false',
        DATABASE_URL_HEALTH: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        RABBITMQ_URL: 'amqp://localhost:5672',
        MINIO_ROOT_USER: 'minio',
        MINIO_ROOT_PASSWORD: 'secret',
      }),
    ).toThrow(/RS256 keypair/);
  });

  it('rejects fixed clocks, wildcard CORS, and development placeholders in production', () => {
    const required = {
      NODE_ENV: 'production',
      ENABLE_DEV_AUTH: 'false',
      JWT_PRIVATE_KEY_PEM: 'private-key',
      JWT_PUBLIC_KEY_PEM: 'public-key',
      DATABASE_URL_HEALTH: 'postgresql://u:p@db:5432/db',
      REDIS_URL: 'redis://redis:6379',
      RABBITMQ_URL: 'amqp://rabbit:5672',
      MINIO_ROOT_USER: 'minio-user',
      MINIO_ROOT_PASSWORD: 'minio-password',
    };

    expect(() => loadGatewayEnv({ ...required, CLOCK_MODE: 'fixed' })).toThrow(/CLOCK_MODE=fixed/);
    expect(() => loadGatewayEnv({ ...required, CORS_ORIGIN: '*' })).toThrow(/Wildcard CORS/);
    expect(() =>
      loadGatewayEnv({
        ...required,
        INTERNAL_SERVICE_SECRET: 'dev_internal_service_secret_change_me',
      }),
    ).toThrow(/development placeholder/);
  });
});
