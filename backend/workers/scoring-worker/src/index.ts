import { EVENT_TYPES } from '@pariksha/contracts';
import { createPgPool, type PoolClient } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics, startMetricsServer } from '@pariksha/observability';
import { createClockFromEnv, loadScoringWorkerEnv, type Clock } from '@pariksha/shared-config';
import { ScoringWorkerProcessor } from './worker.js';

export {
  ScoringWorkerProcessor,
  type ProcessScoringJobOptions,
  type ProcessScoringJobResult,
} from './worker.js';

/**
 * Out-of-order resilient event handler for sheet.ingested and attendance.recorded (Scenario 15).
 */
export async function handleScoringProjectionEvent(
  txClient: PoolClient,
  eventType: string,
  payload: Record<string, unknown>,
  clock: Clock,
): Promise<void> {
  const nowIso = clock.now().toISOString();

  if (eventType === EVENT_TYPES.SHEET_INGESTED) {
    const sheetId = String(payload.sheetId ?? '');
    const sheetCode = String(payload.sheetCode ?? '');
    const applicationId = String(payload.applicationId ?? '');
    const candidateId = String(payload.candidateId ?? '');
    const shiftCode = String(payload.shiftCode ?? '');
    const imageObjectKey = String(payload.imageObjectKey ?? '');
    const imageSha256 = String(payload.imageSha256 ?? '');
    const responses = (payload.responses ?? {}) as Record<string, unknown>;
    if (!sheetId || !applicationId || !imageSha256) return;

    const attendanceRes = await txClient.query<{ status: string }>(
      `SELECT status FROM scoring.attendance_projections WHERE application_id = $1::uuid`,
      [applicationId],
    );
    const attendanceStatus = attendanceRes.rows[0]?.status ?? 'UNKNOWN';

    await txClient.query(
      `INSERT INTO scoring.sheet_projections (
        sheet_id, sheet_code, application_id, candidate_id, shift_code,
        image_object_key, image_sha256, responses_json, attendance_status, updated_at
       ) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6, $7, $8::jsonb, $10, $9::timestamptz)
       ON CONFLICT (application_id) DO UPDATE SET
         responses_json = EXCLUDED.responses_json,
         attendance_status = EXCLUDED.attendance_status,
         updated_at = EXCLUDED.updated_at`,
      [
        sheetId,
        sheetCode,
        applicationId,
        candidateId,
        shiftCode,
        imageObjectKey,
        imageSha256,
        JSON.stringify(responses),
        nowIso,
        attendanceStatus,
      ],
    );
  } else if (eventType === EVENT_TYPES.ATTENDANCE_RECORDED) {
    const applicationId = String(payload.applicationId ?? '');
    const status = String(payload.status ?? '');
    if (!applicationId || (status !== 'PRESENT' && status !== 'ABSENT')) return;

    await txClient.query(
      `INSERT INTO scoring.attendance_projections (application_id, status, updated_at)
       VALUES ($1::uuid, $2, $3::timestamptz)
       ON CONFLICT (application_id) DO UPDATE SET
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at`,
      [applicationId, status, nowIso],
    );

    // Update projection even if attendance arrives after sheet (Scenario 15)
    await txClient.query(
      `UPDATE scoring.sheet_projections
       SET attendance_status = $2,
           updated_at = $3::timestamptz
       WHERE application_id = $1::uuid`,
      [applicationId, status, nowIso],
    );

    if (status === 'ABSENT') {
      await txClient.query(
        `UPDATE scoring.candidate_scores
         SET status = 'FLAGGED_ABSENT'
         WHERE application_id = $1::uuid AND is_active = TRUE`,
        [applicationId],
      );
    } else if (status === 'PRESENT') {
      await txClient.query(
        `UPDATE scoring.candidate_scores
         SET status = 'SCORED'
         WHERE application_id = $1::uuid AND is_active = TRUE AND status = 'PENDING_ATTENDANCE'`,
        [applicationId],
      );
    }
  }
}

async function bootstrap(): Promise<void> {
  const env = loadScoringWorkerEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('scoring-worker', env.LOG_LEVEL);
  const metrics = createServiceMetrics('scoring-worker');
  const metricsServer = startMetricsServer(metrics, env.SCORING_WORKER_METRICS_PORT);

  const pool = createPgPool(env.DATABASE_URL_SCORING, 16);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const processor = new ScoringWorkerProcessor(pool, clock, logger, metrics);
  const outboxRelay = new OutboxRelay(pool, 'scoring', rmq, logger, metrics);

  const projConsumer = new IdempotentConsumer({
    pool,
    schema: 'scoring',
    serviceName: 'scoring-worker',
    consumerGroup: 'scoring-projections-v1',
    queueName: 'scoring.projections.q',
    routingKeys: [EVENT_TYPES.SHEET_INGESTED, EVENT_TYPES.ATTENDANCE_RECORDED],
    prefetch: 4,
    rmq,
    logger,
    metrics,
    handler: async (envelope, txClient) => {
      await handleScoringProjectionEvent(txClient, envelope.eventType, envelope.payload, clock);
    },
  });

  const jobConsumer = new IdempotentConsumer({
    pool,
    schema: 'scoring',
    serviceName: 'scoring-worker',
    consumerGroup: 'scoring-jobs-v1',
    queueName: 'scoring.jobs.q',
    routingKeys: ['scoring.job.requested'],
    prefetch: 1,
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const jobId = String(envelope.payload.jobId ?? '');
      if (!jobId) return;
      logger.info({ jobId }, 'Executing scoring / rescoring job');
      await processor.processJob(jobId, { batchSize: env.SCORING_BATCH_SIZE });
      void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Outbox flush error'));
    },
  });

  await Promise.all([projConsumer.start(), jobConsumer.start()]);
  outboxRelay.startPolling(500);
  logger.info('ParikshaHub scoring-worker listening on projection and job queues');

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 15_000);
    forceTimer.unref?.();
    await outboxRelay.stop();
    await Promise.all([projConsumer.stop(), jobConsumer.stop()]);
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    await Promise.allSettled([pool.end(), rmq.close()]);
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('scoring-worker\\src\\index.ts') ||
    process.argv[1].endsWith('scoring-worker/src/index.ts') ||
    process.argv[1].endsWith('scoring-worker\\dist\\index.js') ||
    process.argv[1].endsWith('scoring-worker/dist/index.js'));

if (isEntrypoint) {
  void bootstrap();
}
