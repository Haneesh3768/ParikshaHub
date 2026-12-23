import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Pool } from '@pariksha/database';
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
import { ResultDomainError, type ResultService } from './result-engine.js';

const DraftRevisionSchema = z.object({
  scores: z
    .array(
      z.object({
        applicationId: z.string().uuid(),
        candidateId: z.string().uuid(),
        applicationNumber: z.string().min(1),
        shiftCode: z.string().min(1),
        rawScore: z.number(),
        incorrectCount: z.number().int().min(0).default(0),
        answerKeyVersion: z.number().int().min(1).default(1),
        submittedAtIso: z.string().datetime(),
        departmentCode: z.string().optional(),
      }),
    )
    .min(1),
  targetMean: z.number().default(50),
  targetStd: z.number().positive().default(10),
  scheduledPublishAtIso: z.string().datetime().nullable().optional(),
  notes: z.string().max(500).optional(),
});

const PublishSchema = z.object({
  requiredShifts: z.array(z.string().min(1)).min(1).default(['SHIFT-1']),
});

const ReconcileGateSchema = z.object({
  shiftCode: z.string().min(3),
  state: z.enum(['PENDING_CUTOFF', 'DISCREPANCY_REVIEW', 'RECONCILED_FINAL']),
});

export interface ResultAppDeps {
  pool: Pool;
  service: ResultService;
  tokenVerifier: TokenVerifier;
  clock: Clock;
  logger: Logger;
  metrics: ServiceMetrics;
  checkHealth?: () => Promise<{ ok: boolean; details?: unknown }>;
}

export function createResultApp(deps: ResultAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '5mb' }));
  app.use(createTracingMiddleware('result-service', deps.logger, deps.metrics));
  const requireAuth = createRequireAuth(deps.tokenVerifier);

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'result-service',
      timestamp: deps.clock.now().toISOString(),
    });
  });

  app.get('/readyz', async (_req, res) => {
    if (!deps.checkHealth) {
      res.status(200).json({ ready: true });
      return;
    }
    const st = await deps.checkHealth();
    res.status(st.ok ? 200 : 503).json({ ready: st.ok, details: st.details });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', deps.metrics.registry.contentType);
    res.status(200).send(await deps.metrics.registry.metrics());
  });

  app.get(
    '/api/v1/admin/results/overview',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'),
    async (_req, res) => {
      const [revRes, gatesRes, meritRes] = await Promise.all([
        deps.pool.query(
          `SELECT * FROM result.result_revisions ORDER BY revision_number DESC LIMIT 20`,
        ),
        deps.pool.query(`SELECT * FROM result.shift_reconciliation_gates ORDER BY shift_code ASC`),
        deps.pool.query(
          `SELECT * FROM result.merit_entries
           WHERE revision_id = (SELECT id FROM result.result_revisions ORDER BY revision_number DESC LIMIT 1)
           ORDER BY rank ASC LIMIT 50`,
        ),
      ]);
      res.status(200).json({
        revisions: revRes.rows,
        gates: gatesRes.rows,
        latestMerit: meritRes.rows,
        serverTime: deps.clock.now().toISOString(),
      });
    },
  );

  app.post(
    '/api/v1/admin/results/gates',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = ReconcileGateSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid gate payload.');
          return;
        }
        await deps.service.recordShiftReconciled(parsed.data.shiftCode, parsed.data.state);
        res.status(200).json(parsed.data);
      } catch (err) {
        next(err);
      }
    },
  );

  app.post(
    '/api/v1/admin/results/revisions',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = DraftRevisionSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid revision payload.',
            parsed.error.flatten(),
          );
          return;
        }
        const out = await deps.service.createDraftRevision(parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(201).json(out);
      } catch (err) {
        if (err instanceof ResultDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  app.post(
    '/api/v1/admin/results/revisions/:revisionId/publish',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = PublishSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid publish payload.');
          return;
        }
        const out = await deps.service.publishRevision(
          req.params.revisionId!,
          parsed.data.requiredShifts,
          {
            sub: req.auth!.sub,
            role: req.auth!.role,
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
          },
        );
        res.status(200).json(out);
      } catch (err) {
        if (err instanceof ResultDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  app.post(
    '/api/v1/admin/results/revisions/:revisionId/rebuild-merit',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const out = await deps.service.rebuildMeritAndReadModel(req.params.revisionId!);
        res.status(200).json(out);
      } catch (err) {
        if (err instanceof ResultDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  // Candidate Result Lookup — strictly isolated from evaluation-service!
  app.get(
    '/api/v1/candidates/:candidateId/result',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res, next) => {
      try {
        const data = await deps.service.getCandidateResult(req.params.candidateId!);
        res.status(200).json(data);
      } catch (err) {
        if (err instanceof ResultDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  app.use((req, res) => {
    sendHttpError(req, res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error({ err }, 'Unhandled error in result-service');
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Unexpected server error.',
        correlationId: req.correlationId ?? 'unknown',
        traceId: req.traceId ?? 'unknown',
      },
    });
  });

  return app;
}
