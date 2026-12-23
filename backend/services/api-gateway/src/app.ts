import crypto from 'node:crypto';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { RoleSchema } from '@pariksha/contracts';
import {
  createTracingMiddleware,
  sendHttpError,
  type Logger,
  type ServiceMetrics,
} from '@pariksha/observability';
import { getScaleProfile, type Clock, type ScaleProfileName } from '@pariksha/shared-config';
import type { JwtService } from './auth/jwt.js';
import type { ReadinessProbeRunner } from './infra/probes.js';
import { createRequireAuth, requireCandidateIsolation, requireRoles } from './middleware/auth.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { proxyHttpRequest } from './proxy.js';

export interface GatewayAppDeps {
  clock: Clock;
  scaleProfile: ScaleProfileName;
  corsOrigin: string;
  enableDevAuth: boolean;
  nodeEnv: 'development' | 'test' | 'production';
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  jwtService: JwtService;
  probes: ReadinessProbeRunner;
  redis?: Redis | null;
  logger: Logger;
  metrics: ServiceMetrics;
  serviceUrls?: {
    candidateExam: string;
    payment: string;
    evaluation?: string;
    result?: string;
    notification?: string;
    paymentGatewaySim: string;
    scanningHubSim?: string;
    notificationSim?: string;
    internalServiceSecret: string;
  };
}

const DevTokenRequestSchema = z.object({
  sub: z.string().min(1).optional(),
  role: RoleSchema,
  candidateId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
});

export function createGatewayApp(deps: GatewayAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (deps.nodeEnv === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use(
    cors({
      origin: deps.corsOrigin.split(',').map((s) => s.trim()),
      credentials: true,
    }),
  );

  // Express JSON skips multipart/form-data cleanly and captures rawBody for webhook HMAC forwarding
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(createTracingMiddleware('api-gateway', deps.logger, deps.metrics));
  app.use(
    createRateLimiter({
      windowMs: deps.rateLimitWindowMs,
      maxRequests: deps.rateLimitMaxRequests,
      redis: deps.redis,
      clock: deps.clock,
    }),
  );

  const requireAuth = createRequireAuth(deps.jwtService);
  const profile = getScaleProfile(deps.scaleProfile);
  const urls = deps.serviceUrls ?? {
    candidateExam: 'http://localhost:4001',
    payment: 'http://localhost:4002',
    evaluation: 'http://localhost:4003',
    result: 'http://localhost:4004',
    notification: 'http://localhost:4005',
    paymentGatewaySim: 'http://localhost:4101',
    scanningHubSim: 'http://localhost:4102',
    notificationSim: 'http://localhost:4103',
    internalServiceSecret:
      deps.nodeEnv === 'production'
        ? (() => {
            throw new Error('serviceUrls.internalServiceSecret is mandatory in production.');
          })()
        : 'dev_internal_service_secret_change_me',
  };

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'api-gateway',
      timestamp: deps.clock.now().toISOString(),
      scaleProfile: profile.name,
    });
  });

  app.get('/readyz', async (req, res) => {
    const report = await deps.probes.checkAll();
    res.status(report.ready ? 200 : 503).json({
      ...report,
      correlationId: req.correlationId,
      traceId: req.traceId,
      timestamp: deps.clock.now().toISOString(),
    });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', deps.metrics.registry.contentType);
    res.status(200).send(await deps.metrics.registry.metrics());
  });

  app.get('/.well-known/jwks.json', (_req, res) => {
    res.status(200).json(deps.jwtService.getJwks());
  });

  app.get('/api/v1/system/health', async (req, res) => {
    try {
      const report = await deps.probes.checkAll();
      const safeDependencies = Object.fromEntries(
        Object.entries(report.dependencies).map(([k, v]) => [
          k,
          { ok: v.ok, latencyMs: v.latencyMs },
        ]),
      );
      res.status(report.ready ? 200 : 503).json({
        gateway: 'ok',
        ready: report.ready,
        scaleProfile: profile,
        serverTime: deps.clock.now().toISOString(),
        dependencies: safeDependencies,
        correlationId: req.correlationId,
        traceId: req.traceId,
      });
    } catch {
      sendHttpError(req, res, 503, 'HEALTH_CHECK_FAILED', 'Unable to inspect system health.');
    }
  });

  // --- Candidate Registration & Login (Signed RS256 JWT) ---

  app.post('/api/v1/auth/register', async (req, res) => {
    try {
      const upstream = await fetch(`${urls.candidateExam}/internal/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-secret': urls.internalServiceSecret,
          ...(req.correlationId ? { 'x-correlation-id': req.correlationId } : {}),
          ...(req.traceId ? { 'x-trace-id': req.traceId } : {}),
        },
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(10_000),
      });

      const body = (await upstream.json()) as {
        id?: string;
        email?: string;
        phone?: string;
        role?: 'CANDIDATE';
        error?: unknown;
      };
      if (!upstream.ok || !body.id) {
        res.status(upstream.status).json(body);
        return;
      }

      const accessToken = await deps.jwtService.signAccessToken({
        sub: body.id,
        role: 'CANDIDATE',
        candidateId: body.id,
      });

      res.status(201).json({
        accessToken,
        tokenType: 'Bearer',
        claims: { sub: body.id, role: 'CANDIDATE', candidateId: body.id },
        candidate: body,
      });
    } catch {
      sendHttpError(
        req,
        res,
        502,
        'UPSTREAM_UNAVAILABLE',
        'Authentication service is temporarily unavailable.',
      );
    }
  });

  app.post('/api/v1/auth/login', async (req, res) => {
    try {
      const upstream = await fetch(`${urls.candidateExam}/internal/auth/verify-credentials`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-secret': urls.internalServiceSecret,
          ...(req.correlationId ? { 'x-correlation-id': req.correlationId } : {}),
          ...(req.traceId ? { 'x-trace-id': req.traceId } : {}),
        },
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(10_000),
      });

      const body = (await upstream.json()) as {
        id?: string;
        email?: string;
        phone?: string;
        role?: 'CANDIDATE';
        error?: unknown;
      };
      if (!upstream.ok || !body.id) {
        res.status(upstream.status).json(body);
        return;
      }

      const accessToken = await deps.jwtService.signAccessToken({
        sub: body.id,
        role: 'CANDIDATE',
        candidateId: body.id,
      });

      res.status(200).json({
        accessToken,
        tokenType: 'Bearer',
        claims: { sub: body.id, role: 'CANDIDATE', candidateId: body.id },
        candidate: body,
      });
    } catch {
      sendHttpError(
        req,
        res,
        502,
        'UPSTREAM_UNAVAILABLE',
        'Authentication service is temporarily unavailable.',
      );
    }
  });

  // --- Development Token Issuer (Blocked in Production) ---

  app.post('/api/v1/auth/dev-token', async (req, res) => {
    if (!deps.enableDevAuth || deps.nodeEnv === 'production') {
      res.status(403).json({
        error: {
          code: 'DEV_AUTH_DISABLED',
          message: 'Dev token issuance is disabled in this environment.',
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        },
      });
      return;
    }

    const parsed = DevTokenRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid dev-token request payload.',
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
          details: parsed.error.flatten(),
        },
      });
      return;
    }

    const { role } = parsed.data;
    const candidateId =
      role === 'CANDIDATE'
        ? (parsed.data.candidateId ?? crypto.randomUUID())
        : parsed.data.candidateId;
    const departmentId =
      role === 'DEPARTMENT_USER'
        ? (parsed.data.departmentId ?? crypto.randomUUID())
        : parsed.data.departmentId;
    const sub = parsed.data.sub ?? candidateId ?? `${role.toLowerCase()}-dev-user`;

    const accessToken = await deps.jwtService.signAccessToken({
      sub,
      role,
      candidateId,
      departmentId,
    });

    res.status(200).json({
      accessToken,
      tokenType: 'Bearer',
      claims: { sub, role, candidateId, departmentId },
      issuedAt: deps.clock.now().toISOString(),
    });
  });

  app.get('/api/v1/auth/me', requireAuth, (req, res) => {
    res.status(200).json({
      actor: req.auth,
      correlationId: req.correlationId,
      traceId: req.traceId,
    });
  });

  app.get(
    '/api/v1/candidates/:candidateId/isolation-probe',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    (req, res) => {
      res.status(200).json({
        allowed: true,
        targetCandidateId: req.params.candidateId,
        accessedBy: {
          sub: req.auth!.sub,
          role: req.auth!.role,
          candidateId: req.auth!.candidateId ?? null,
        },
        correlationId: req.correlationId,
        traceId: req.traceId,
      });
    },
  );

  app.get(
    '/api/v1/admin/system-status',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res) => {
      const report = await deps.probes.checkAll();
      res.status(200).json({
        authorizedAs: req.auth!.role,
        scaleProfile: profile,
        serverTime: deps.clock.now().toISOString(),
        readiness: report,
        correlationId: req.correlationId,
        traceId: req.traceId,
      });
    },
  );

  // --- Downstream Service Proxies ---

  app.get('/api/v1/applications/reference-data', (req, res) => {
    void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`);
  });

  app.use(
    '/api/v1/candidates/:candidateId/payments',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'FINANCE_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.payment}${req.originalUrl}`);
    },
  );

  app.get(
    '/api/v1/candidates/:candidateId/result',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    (req, res) => {
      void proxyHttpRequest(
        req,
        res,
        `${urls.result ?? 'http://localhost:4004'}${req.originalUrl}`,
      );
    },
  );

  app.use(
    '/api/v1/candidates/:candidateId',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`);
    },
  );

  app.get(
    '/api/v1/admin/applications',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'FINANCE_ADMIN', 'HELPDESK_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`);
    },
  );

  app.use(
    '/api/v1/admin/exam',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`, 120_000);
    },
  );

  app.use(
    '/api/v1/admin/admit-cards',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`, 60_000);
    },
  );

  app.post(
    '/api/v1/admit-cards/verify',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER', 'SCANNING_OPERATOR'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.candidateExam}${req.originalUrl}`);
    },
  );

  app.post('/api/v1/payments/webhooks/gateway', (req, res) => {
    void proxyHttpRequest(req, res, `${urls.payment}${req.originalUrl}`);
  });

  app.post('/api/v1/payments/initiate', requireAuth, requireRoles('CANDIDATE'), (req, res) => {
    void proxyHttpRequest(req, res, `${urls.payment}${req.originalUrl}`);
  });

  app.post(
    '/api/v1/payments/:intentId/reconcile',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'FINANCE_ADMIN'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.payment}${req.originalUrl}`);
    },
  );

  app.get(
    '/api/v1/admin/payments',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'FINANCE_ADMIN'),
    (req, res) => {
      void proxyHttpRequest(req, res, `${urls.payment}${req.originalUrl}`);
    },
  );

  app.use(
    '/api/v1/admin/scanning',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'SCANNING_OPERATOR', 'EVALUATION_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(
        req,
        res,
        `${urls.evaluation ?? 'http://localhost:4003'}${req.originalUrl}`,
        60_000,
      );
    },
  );

  app.use(
    '/api/v1/admin/results',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(
        req,
        res,
        `${urls.result ?? 'http://localhost:4004'}${req.originalUrl}`,
        60_000,
      );
    },
  );

  app.use(
    '/api/v1/admin/scoring',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'),
    (req, res) => {
      void proxyHttpRequest(
        req,
        res,
        `${urls.evaluation ?? 'http://localhost:4003'}${req.originalUrl}`,
        60_000,
      );
    },
  );

  app.use(
    '/api/v1/admin/notifications',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    (req, res) => {
      void proxyHttpRequest(
        req,
        res,
        `${urls.notification ?? 'http://localhost:4005'}${req.originalUrl}`,
        60_000,
      );
    },
  );

  app.use(
    '/api/v1/simulators/notification-sim',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    (req, res) => {
      if (deps.nodeEnv === 'production') {
        sendHttpError(
          req,
          res,
          403,
          'SIMULATOR_DISABLED',
          'Simulators are disabled in production.',
        );
        return;
      }
      const suffix = req.originalUrl.replace(/^\/api\/v1\/simulators\/notification-sim/, '/admin');
      void proxyHttpRequest(
        req,
        res,
        `${urls.notificationSim ?? 'http://localhost:4103'}${suffix}`,
      );
    },
  );

  app.use(
    '/api/v1/simulators/scanning-hub',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'SCANNING_OPERATOR'),
    (req, res) => {
      if (deps.nodeEnv === 'production') {
        sendHttpError(
          req,
          res,
          403,
          'SIMULATOR_DISABLED',
          'Simulators are disabled in production.',
        );
        return;
      }
      const suffix = req.originalUrl.replace(/^\/api\/v1\/simulators\/scanning-hub/, '/admin');
      void proxyHttpRequest(req, res, `${urls.scanningHubSim ?? 'http://localhost:4102'}${suffix}`);
    },
  );

  app.use(
    '/api/v1/simulators/payment-gateway',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'FINANCE_ADMIN'),
    (req, res) => {
      if (deps.nodeEnv === 'production') {
        sendHttpError(
          req,
          res,
          403,
          'SIMULATOR_DISABLED',
          'Simulators are disabled in production.',
        );
        return;
      }
      const suffix = req.originalUrl.replace(/^\/api\/v1\/simulators\/payment-gateway/, '/admin');
      void proxyHttpRequest(req, res, `${urls.paymentGatewaySim}${suffix}`);
    },
  );

  app.use((req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.originalUrl} not found`,
        correlationId: req.correlationId ?? 'unknown',
        traceId: req.traceId ?? 'unknown',
      },
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      sendHttpError(req, res, 400, 'INVALID_JSON', 'Malformed JSON request body.');
      return;
    }
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      sendHttpError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit.');
      return;
    }
    deps.logger.error({ err }, 'Unhandled gateway error');
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Unexpected gateway error occurred.',
        correlationId: req.correlationId ?? 'unknown',
        traceId: req.traceId ?? 'unknown',
      },
    });
  });

  return app;
}
