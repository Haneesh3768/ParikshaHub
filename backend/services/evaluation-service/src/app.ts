import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  createTracingMiddleware,
  type Logger,
  type ServiceMetrics,
  type TokenVerifier,
} from '@pariksha/observability';
import type { Pool } from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';
import { createScanningRouter } from './modules/scanning/router.js';
import type { ScanningService } from './modules/scanning/service.js';
import { createScoringRouter } from './modules/scoring/router.js';
import type { ScoringService } from './modules/scoring/service.js';

export interface EvaluationAppDeps {
  scanningPool: Pool;
  scanningService: ScanningService;
  scoring?: {
    scoringPool: Pool;
    scoringService: ScoringService;
    onSyncRequested?: () => Promise<number>;
  };
  tokenVerifier: TokenVerifier;
  clock: Clock;
  logger: Logger;
  metrics: ServiceMetrics;
  checkHealth?: () => Promise<{ ok: boolean; details?: unknown }>;
}

export function createEvaluationApp(deps: EvaluationAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '5mb' }));
  app.use(createTracingMiddleware('evaluation-service', deps.logger, deps.metrics));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'evaluation-service',
      modules: deps.scoring ? ['scanning', 'scoring'] : ['scanning'],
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

  app.use(
    createScanningRouter({
      pool: deps.scanningPool,
      service: deps.scanningService,
      tokenVerifier: deps.tokenVerifier,
    }),
  );
  if (deps.scoring) {
    app.use(
      createScoringRouter({
        pool: deps.scoring.scoringPool,
        service: deps.scoring.scoringService,
        tokenVerifier: deps.tokenVerifier,
        onSyncRequested: deps.scoring.onSyncRequested,
      }),
    );
  }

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
    deps.logger.error({ err }, 'Unhandled error in evaluation-service');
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
