import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  createRequireAuth,
  createTracingMiddleware,
  requireCandidateIsolation,
  requireRoles,
  sendHttpError,
  type Logger,
  type ServiceMetrics,
  type TokenVerifier,
} from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';
import type { PrismaClient } from './generated/prisma/index.js';
import {
  PaymentDomainError,
  type PaymentProcessor,
  verifyGatewaySignature,
} from './payment-processor.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

const InitiatePaymentSchema = z.object({
  applicationId: z.string().uuid(),
});

const GatewayWebhookSchema = z.object({
  gatewayOrderId: z.string().min(1),
  merchantOrderId: z.string().uuid(),
  gatewayTxId: z.string().min(1),
  amountPaise: z.number().int().min(1),
  currency: z.string().default('INR'),
  outcome: z.enum(['SUCCEEDED', 'FAILED']),
  occurredAt: z.string().optional(),
});

export interface PaymentAppDeps {
  prisma: PrismaClient;
  processor: PaymentProcessor;
  tokenVerifier: TokenVerifier;
  webhookSecret: string;
  clock: Clock;
  logger: Logger;
  metrics: ServiceMetrics;
  checkHealth?: () => Promise<{ ok: boolean; details?: unknown }>;
}

export function createPaymentApp(deps: PaymentAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
  );

  app.use(createTracingMiddleware('payment-service', deps.logger, deps.metrics));

  const requireAuth = createRequireAuth(deps.tokenVerifier);

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'payment-service',
      timestamp: deps.clock.now().toISOString(),
    });
  });

  app.get('/readyz', async (_req, res) => {
    if (!deps.checkHealth) {
      res.status(200).json({ ready: true });
      return;
    }
    const status = await deps.checkHealth();
    res.status(status.ok ? 200 : 503).json({ ready: status.ok, details: status.details });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', deps.metrics.registry.contentType);
    res.status(200).send(await deps.metrics.registry.metrics());
  });

  app.post(
    '/api/v1/payments/initiate',
    requireAuth,
    requireRoles('CANDIDATE'),
    async (req, res, next) => {
      try {
        const parsed = InitiatePaymentSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'applicationId (UUID) is required.',
            parsed.error.flatten(),
          );
          return;
        }

        const candidateId = req.auth!.candidateId;
        if (!candidateId) {
          sendHttpError(req, res, 403, 'CANDIDATE_ID_REQUIRED', 'Missing candidateId claim.');
          return;
        }

        const idempotencyKey = req.header('idempotency-key')?.trim() || undefined;
        const result = await deps.processor.initiateApplicationPayment({
          applicationId: parsed.data.applicationId,
          candidateId,
          actorId: req.auth!.sub,
          actorRole: req.auth!.role,
          idempotencyKey,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });

        res.status(result.httpStatus).json({
          paymentIntent: result.paymentIntent,
          idempotentReplay: result.idempotentReplay,
          message: result.message,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  app.post('/api/v1/payments/webhooks/gateway', async (req, res, next) => {
    try {
      const sig = req.header('x-gateway-signature') ?? '';
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body), 'utf8');
      if (!verifyGatewaySignature(rawBody, sig, deps.webhookSecret)) {
        sendHttpError(
          req,
          res,
          401,
          'INVALID_WEBHOOK_SIGNATURE',
          'Invalid gateway webhook signature.',
        );
        return;
      }

      const parsed = GatewayWebhookSchema.safeParse(req.body);
      if (!parsed.success) {
        sendHttpError(
          req,
          res,
          400,
          'VALIDATION_ERROR',
          'Malformed webhook payload.',
          parsed.error.flatten(),
        );
        return;
      }

      const outcome = await deps.processor.applyGatewayOutcome({
        merchantOrderId: parsed.data.merchantOrderId,
        gatewayOrderId: parsed.data.gatewayOrderId,
        gatewayTxId: parsed.data.gatewayTxId,
        amountPaise: parsed.data.amountPaise,
        outcome: parsed.data.outcome,
        source: 'WEBHOOK',
        rawPayload: req.body as Record<string, unknown>,
        correlationId: req.correlationId ?? 'unknown',
        traceId: req.traceId ?? 'unknown',
      });

      if (outcome.outcomeState === 'INTENT_NOT_FOUND') {
        sendHttpError(req, res, 404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found.');
        return;
      }
      if (outcome.outcomeState === 'AMOUNT_MISMATCH') {
        sendHttpError(
          req,
          res,
          400,
          'AMOUNT_MISMATCH',
          'Callback amount does not match intent amount.',
        );
        return;
      }

      res.status(200).json(outcome);
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/v1/payments/:intentId/reconcile',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'FINANCE_ADMIN'),
    async (req, res, next) => {
      try {
        const intentId = req.params.intentId!;
        const intent = await deps.prisma.paymentIntent.findUnique({ where: { id: intentId } });
        if (!intent) {
          sendHttpError(req, res, 404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found.');
          return;
        }
        if (req.auth!.role === 'CANDIDATE' && req.auth!.candidateId !== intent.candidateId) {
          sendHttpError(
            req,
            res,
            403,
            'CANDIDATE_ISOLATION_VIOLATION',
            'Candidates cannot reconcile another candidate payment.',
          );
          return;
        }

        const result = await deps.processor.reconcilePaymentIntent(intentId, {
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        const refreshed = await deps.prisma.paymentIntent.findUnique({
          where: { id: intentId },
          include: { transactions: { orderBy: { receivedAt: 'asc' } } },
        });
        res.status(200).json({ ...result, paymentIntent: refreshed });
      } catch (err) {
        next(err);
      }
    },
  );

  app.get(
    '/api/v1/candidates/:candidateId/payments',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'FINANCE_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const payments = await deps.prisma.paymentIntent.findMany({
        where: { candidateId: req.params.candidateId! },
        orderBy: { createdAt: 'desc' },
        include: {
          transactions: { orderBy: { receivedAt: 'asc' } },
          refunds: true,
        },
      });
      res.status(200).json({ payments });
    },
  );

  app.get(
    '/api/v1/admin/payments',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'FINANCE_ADMIN'),
    async (req, res) => {
      const limit = Math.min(Number(req.query.limit ?? 50), 200);
      const payments = await deps.prisma.paymentIntent.findMany({
        take: Number.isFinite(limit) && limit > 0 ? limit : 50,
        orderBy: { createdAt: 'desc' },
        include: {
          transactions: { orderBy: { receivedAt: 'asc' } },
          refunds: true,
        },
      });
      res.status(200).json({ payments });
    },
  );

  app.use((req, res) => {
    sendHttpError(req, res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof PaymentDomainError) {
      sendHttpError(req, res, err.status, err.code, err.message);
      return;
    }
    deps.logger.error({ err }, 'Unhandled error in payment-service');
    sendHttpError(req, res, 500, 'INTERNAL_SERVER_ERROR', 'Unexpected server error.');
  });

  return app;
}
