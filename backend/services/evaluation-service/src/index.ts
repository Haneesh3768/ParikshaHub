import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import {
  createJwksOrPemVerifier,
  createLogger,
  createServiceMetrics,
} from '@pariksha/observability';
import { SheetObjectStorage } from '@pariksha/object-storage';
import { createClockFromEnv, loadEvaluationServiceEnv } from '@pariksha/shared-config';
import { createEvaluationApp } from './app.js';
import { ScanningService } from './modules/scanning/service.js';
import { ScoringService } from './modules/scoring/service.js';

async function bootstrap(): Promise<void> {
  const env = loadEvaluationServiceEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('evaluation-service', env.LOG_LEVEL);
  const metrics = createServiceMetrics('evaluation-service');

  const scanningPool = createPgPool(env.DATABASE_URL_SCANNING, 10);
  const scoringPool = createPgPool(env.DATABASE_URL_SCORING, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const storage = new SheetObjectStorage({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    bucket: env.MINIO_BUCKET_SHEETS,
  });

  const tokenVerifier = await createJwksOrPemVerifier({
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
    jwksUrl: env.JWKS_URL,
    clock,
  });

  const outboxRelay = new OutboxRelay(scanningPool, 'scanning', rmq, logger, metrics);
  const scoringOutboxRelay = new OutboxRelay(scoringPool, 'scoring', rmq, logger, metrics);
  outboxRelay.startPolling(300);
  scoringOutboxRelay.startPolling(300);

  const scanningService = new ScanningService(scanningPool, storage, clock, () => {
    void outboxRelay
      .flushOnce()
      .catch((err) => logger.warn({ err }, 'Immediate outbox flush error'));
  });
  const scoringService = new ScoringService(scoringPool, clock, () => {
    void scoringOutboxRelay
      .flushOnce()
      .catch((err) => logger.warn({ err }, 'Immediate scoring outbox flush error'));
  });

  /**
   * Synchronizes already-ingested scanning sheets & attendance into scoring.sheet_projections
   * via DTOs (zero cross-schema SQL joins).
   */
  const syncScoringProjections = async (): Promise<number> => {
    const [sheetsRes, attRes] = await Promise.all([
      scanningPool.query<{
        id: string;
        sheet_code: string;
        application_id: string;
        candidate_id: string;
        shift_code: string;
        image_object_key: string;
        image_sha256: string;
        responses_json: Record<string, unknown> | null;
      }>(
        `SELECT id, sheet_code, application_id, candidate_id, shift_code,
                image_object_key, image_sha256, responses_json
         FROM scanning.answer_sheets
         WHERE status = 'INGESTED' AND responses_json IS NOT NULL`,
      ),
      scanningPool.query<{ application_id: string; status: string }>(
        `SELECT application_id, status FROM scanning.attendance_records`,
      ),
    ]);
    const attByApp = new Map(attRes.rows.map((r) => [r.application_id, r.status]));
    return scoringService.syncSheetProjections(
      sheetsRes.rows.map((s) => ({
        sheetId: s.id,
        sheetCode: s.sheet_code,
        applicationId: s.application_id,
        candidateId: s.candidate_id,
        shiftCode: s.shift_code,
        imageObjectKey: s.image_object_key,
        imageSha256: s.image_sha256,
        responsesJson: s.responses_json ?? {},
        attendanceStatus: attByApp.get(s.application_id) ?? 'UNKNOWN',
      })),
    );
  };

  try {
    const synced = await syncScoringProjections();
    if (synced > 0) {
      logger.info({ synced }, 'Synchronized INGESTED scanning sheets into scoring projections');
    }
  } catch (err) {
    logger.warn({ err }, 'Initial scanning-to-scoring projection sync skipped');
  }

  const app = createEvaluationApp({
    scanningPool,
    scanningService,
    scoring: { scoringPool, scoringService, onSyncRequested: syncScoringProjections },
    tokenVerifier,
    clock,
    logger,
    metrics,
    checkHealth: async () => {
      const [scanPg, scorePg, broker] = await Promise.all([
        checkPostgresHealth(scanningPool),
        checkPostgresHealth(scoringPool),
        rmq.checkHealth(),
      ]);
      return {
        ok: scanPg.ok && scorePg.ok && broker.ok,
        details: { scanningDb: scanPg, scoringDb: scorePg, rabbitmq: broker },
      };
    },
  });

  const server = app.listen(env.EVALUATION_SERVICE_PORT, () => {
    logger.info(
      { port: env.EVALUATION_SERVICE_PORT },
      'ParikshaHub evaluation-service (scanning + scoring) listening',
    );
  });

  const shutdown = async (): Promise<void> => {
    outboxRelay.stop();
    scoringOutboxRelay.stop();
    server.close(async () => {
      await Promise.allSettled([scanningPool.end(), scoringPool.end(), rmq.close()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
