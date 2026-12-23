import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { InjectableClock } from '@pariksha/shared-config';
import { createGatewayApp } from '../../../backend/services/api-gateway/src/app.js';
import { JwtService } from '../../../backend/services/api-gateway/src/auth/jwt.js';

describe('api-gateway — auth, RBAC, BOLA isolation, probes, and rate limiting', () => {
  const clock = new InjectableClock('2026-12-22T12:00:00.000Z');
  let jwtService: JwtService;
  let probesReady = true;

  beforeAll(async () => {
    jwtService = await JwtService.create(
      {
        issuer: 'pariksha-hub.gov.local',
        audience: 'pariksha-hub-clients',
        accessTtlSeconds: 900,
        allowEphemeralDevKey: true,
      },
      clock,
    );
  });

  function buildTestApp(overrides?: {
    enableDevAuth?: boolean;
    nodeEnv?: 'development' | 'test' | 'production';
    rateLimitMaxRequests?: number;
  }) {
    return createGatewayApp({
      clock,
      scaleProfile: 'SMOKE',
      corsOrigin: 'http://localhost:5173',
      enableDevAuth: overrides?.enableDevAuth ?? true,
      nodeEnv: overrides?.nodeEnv ?? 'test',
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: overrides?.rateLimitMaxRequests ?? 100,
      serviceUrls: {
        candidateExam: 'http://localhost:4001',
        payment: 'http://localhost:4002',
        evaluation: 'http://localhost:4003',
        result: 'http://localhost:4004',
        notification: 'http://localhost:4005',
        paymentGatewaySim: 'http://localhost:4101',
        scanningHubSim: 'http://localhost:4102',
        notificationSim: 'http://localhost:4103',
        internalServiceSecret: 'unit-test-strong-secret-value-001',
      },
      jwtService,
      probes: {
        async checkAll() {
          return {
            ready: probesReady,
            dependencies: {
              postgres: { ok: probesReady, latencyMs: 1.2 },
              redis: { ok: true, latencyMs: 0.8 },
              rabbitmq: { ok: true, latencyMs: 2.1 },
              minio: { ok: true, latencyMs: 3.4 },
            },
          };
        },
      },
      logger: createLogger('api-gateway-test', 'silent'),
      metrics: createServiceMetrics('api-gateway-test'),
    });
  }

  it('returns /healthz with clock timestamp and propagates correlation/trace headers', async () => {
    const app = buildTestApp();
    const res = await request(app).get('/healthz').set('x-correlation-id', 'my-corr-id-1');

    expect(res.status).toBe(200);
    expect(res.body.timestamp).toBe('2026-12-22T12:00:00.000Z');
    expect(res.headers['x-correlation-id']).toBe('my-corr-id-1');
    expect(res.headers['x-trace-id']).toBeTruthy();
  });

  it('reflects dependency health on /readyz and exposes Prometheus /metrics + JWKS', async () => {
    const app = buildTestApp();
    probesReady = true;
    const readyRes = await request(app).get('/readyz');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ready).toBe(true);

    probesReady = false;
    const unreadyRes = await request(app).get('/readyz');
    expect(unreadyRes.status).toBe(503);
    expect(unreadyRes.body.ready).toBe(false);
    probesReady = true;

    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain('pariksha_http_requests_total');

    const jwksRes = await request(app).get('/.well-known/jwks.json');
    expect(jwksRes.status).toBe(200);
    expect(jwksRes.body.keys[0].alg).toBe('RS256');
  });

  it('enforces RBAC and strict candidate BOLA isolation across roles', async () => {
    const app = buildTestApp();
    const candidateA = crypto.randomUUID();
    const candidateB = crypto.randomUUID();

    const candTokenRes = await request(app).post('/api/v1/auth/dev-token').send({
      role: 'CANDIDATE',
      candidateId: candidateA,
      sub: candidateA,
    });
    expect(candTokenRes.status).toBe(200);
    const candToken = candTokenRes.body.accessToken as string;

    // Candidate accessing own isolation probe -> 200
    const ownRes = await request(app)
      .get(`/api/v1/candidates/${candidateA}/isolation-probe`)
      .set('Authorization', `Bearer ${candToken}`);
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.allowed).toBe(true);

    // Candidate accessing another candidate -> 403 CANDIDATE_ISOLATION_VIOLATION
    const otherRes = await request(app)
      .get(`/api/v1/candidates/${candidateB}/isolation-probe`)
      .set('Authorization', `Bearer ${candToken}`);
    expect(otherRes.status).toBe(403);
    expect(otherRes.body.error.code).toBe('CANDIDATE_ISOLATION_VIOLATION');

    // Candidate calling admin endpoint -> 403 FORBIDDEN_ROLE
    const candAdminRes = await request(app)
      .get('/api/v1/admin/system-status')
      .set('Authorization', `Bearer ${candToken}`);
    expect(candAdminRes.status).toBe(403);
    expect(candAdminRes.body.error.code).toBe('FORBIDDEN_ROLE');

    // Helpdesk officer reading candidate B -> 200
    const helpdeskRes = await request(app).post('/api/v1/auth/dev-token').send({
      role: 'HELPDESK_OFFICER',
    });
    const helpdeskProbe = await request(app)
      .get(`/api/v1/candidates/${candidateB}/isolation-probe`)
      .set('Authorization', `Bearer ${helpdeskRes.body.accessToken}`);
    expect(helpdeskProbe.status).toBe(200);

    // Super admin calling admin endpoint -> 200
    const superAdminRes = await request(app).post('/api/v1/auth/dev-token').send({
      role: 'SUPER_ADMIN',
    });
    const adminStatus = await request(app)
      .get('/api/v1/admin/system-status')
      .set('Authorization', `Bearer ${superAdminRes.body.accessToken}`);
    expect(adminStatus.status).toBe(200);
    expect(adminStatus.body.authorizedAs).toBe('SUPER_ADMIN');
  });

  it('blocks dev-token issuance in production or when disabled and enforces rate limits', async () => {
    const prodApp = buildTestApp({ enableDevAuth: false, nodeEnv: 'production' });
    const devRes = await request(prodApp)
      .post('/api/v1/auth/dev-token')
      .send({ role: 'SUPER_ADMIN' });
    expect(devRes.status).toBe(403);
    expect(devRes.body.error.code).toBe('DEV_AUTH_DISABLED');

    const limitedApp = buildTestApp({ rateLimitMaxRequests: 2 });
    const r1 = await request(limitedApp).get('/api/v1/system/health');
    const r2 = await request(limitedApp).get('/api/v1/system/health');
    const r3 = await request(limitedApp).get('/api/v1/system/health');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
