import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Pool } from '@pariksha/database';
import { createTracingMiddleware, type ServiceMetrics } from '@pariksha/observability';
import type { AdmitCardStorage } from '@pariksha/object-storage';
import { createAdmitCardModuleRouter } from './modules/admit-card/router.js';
import type { AdmitCardService } from './modules/admit-card/service.js';
import {
  createApplicationModuleRouter,
  type ApplicationRouterDeps,
} from './modules/application/router.js';
import { createExaminationModuleRouter } from './modules/examination/router.js';
import type { ExaminationService } from './modules/examination/service.js';

export interface CandidateExamAppDeps extends ApplicationRouterDeps {
  metrics: ServiceMetrics;
  checkHealth?: () => Promise<{ ok: boolean; details?: unknown }>;
  examination?: {
    examPool: Pool;
    examService: ExaminationService;
  };
  admitCard?: {
    cardPool: Pool;
    cardService: AdmitCardService;
    cardStorage: AdmitCardStorage;
    qrSecret: string;
    onSyncRequested?: () => Promise<number>;
  };
}

export function createCandidateExamApp(deps: CandidateExamAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use(createTracingMiddleware('candidate-exam-service', deps.logger, deps.metrics));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'candidate-exam-service',
      modules: [
        'application',
        ...(deps.examination ? ['examination'] : []),
        ...(deps.admitCard ? ['admit_card'] : []),
      ],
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

  app.use(createApplicationModuleRouter(deps));
  if (deps.examination) {
    app.use(
      createExaminationModuleRouter({
        examPool: deps.examination.examPool,
        examService: deps.examination.examService,
        tokenVerifier: deps.tokenVerifier,
      }),
    );
  }
  if (deps.admitCard) {
    app.use(
      createAdmitCardModuleRouter({
        cardPool: deps.admitCard.cardPool,
        cardService: deps.admitCard.cardService,
        cardStorage: deps.admitCard.cardStorage,
        qrSecret: deps.admitCard.qrSecret,
        tokenVerifier: deps.tokenVerifier,
        onSyncRequested: deps.admitCard.onSyncRequested,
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
    if (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name: string }).name === 'MulterError' &&
      'code' in err &&
      (err as { code: string }).code === 'LIMIT_FILE_SIZE'
    ) {
      res.status(413).json({
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'Uploaded file exceeds maximum allowed size.',
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        },
      });
      return;
    }
    deps.logger.error({ err }, 'Unhandled error in candidate-exam-service');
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
