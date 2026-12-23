import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import { EVENT_TYPES, formatAdmitCardNumber, signAdmitCardQrToken } from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withAdvisoryLock,
  withTransaction,
  type Pool,
} from '@pariksha/database';
import type { Logger, ServiceMetrics } from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';
import { renderAdmitCardPdf } from './pdf-generator.js';
import type { AdmitCardStorage } from './storage.js';

export interface ProcessCardJobOptions {
  batchSize?: number;
  concurrency?: number;
  simulateCrashAfter?: number;
  afterItemCommit?: (processedInCall: number, lastSeqIndex: number) => void | Promise<void>;
}

export interface ProcessCardJobResult {
  jobId: string;
  status: 'COMPLETED';
  generatedCount: number;
  skippedAlreadyDone: number;
}

export class AdmitCardWorkerProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly storage: AdmitCardStorage,
    private readonly qrSecret: string,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics?: ServiceMetrics,
    private readonly redis?: Redis | null,
  ) {}

  async processJob(jobId: string, options?: ProcessCardJobOptions): Promise<ProcessCardJobResult> {
    return withAdvisoryLock(
      this.pool,
      `admit-card:job:${jobId}`,
      () => this.executeJobLocked(jobId, options),
      { waitMs: 2_000 },
    );
  }

  private async executeJobLocked(
    jobId: string,
    options?: ProcessCardJobOptions,
  ): Promise<ProcessCardJobResult> {
    const batchSize = options?.batchSize ?? 25;
    // Keep sequential execution when deterministic crash/hook callbacks are supplied;
    // fan out across bounded concurrent workers during normal production batches.
    const concurrency =
      options?.simulateCrashAfter !== undefined || options?.afterItemCommit !== undefined
        ? 1
        : Math.max(1, Math.min(8, options?.concurrency ?? 4));

    const jobMetaRes = await this.pool.query<{
      id: string;
      job_mode: string;
      status: string;
      total_cards: number;
      last_processed_index: number;
      generated_count: number;
    }>(`SELECT * FROM admit_card.admit_card_jobs WHERE id = $1::uuid`, [jobId]);

    const jobMeta = jobMetaRes.rows[0];
    if (!jobMeta) {
      throw new Error(`AdmitCardJob ${jobId} not found.`);
    }
    if (jobMeta.status === 'COMPLETED') {
      return {
        jobId,
        status: 'COMPLETED',
        generatedCount: jobMeta.generated_count,
        skippedAlreadyDone: jobMeta.total_cards,
      };
    }

    await this.pool.query(
      `UPDATE admit_card.admit_card_jobs SET status = 'RUNNING', error_message = NULL WHERE id = $1::uuid`,
      [jobId],
    );

    let processedInCall = 0;
    let newlyGenerated = 0;
    let skippedAlreadyDone = 0;

    try {
      while (true) {
        const itemsRes = await this.pool.query<{
          seq_index: number;
          application_id: string;
          candidate_id: string;
          target_version: number;
          trigger_reason: string;
        }>(
          `SELECT seq_index, application_id, candidate_id, target_version, trigger_reason
           FROM admit_card.admit_card_job_items
           WHERE job_id = $1::uuid AND status = 'PENDING'
           ORDER BY seq_index ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED`,
          [jobId, batchSize],
        );

        if (itemsRes.rows.length === 0) {
          break;
        }

        const processOne = async (item: (typeof itemsRes.rows)[number]): Promise<void> => {
          // Idempotent crash check: was this (application_id, target_version) already issued?
          const existingCardRes = await this.pool.query<{ id: string }>(
            `SELECT id FROM admit_card.admit_cards
             WHERE application_id = $1::uuid AND card_version = $2`,
            [item.application_id, item.target_version],
          );

          if (existingCardRes.rows.length > 0) {
            await withTransaction(this.pool, async (client) => {
              await client.query(
                `UPDATE admit_card.admit_card_job_items
                 SET status = 'DONE'
                 WHERE job_id = $1::uuid AND seq_index = $2`,
                [jobId, item.seq_index],
              );
              await client.query(
                `UPDATE admit_card.admit_card_jobs
                 SET last_processed_index = GREATEST(last_processed_index, $2)
                 WHERE id = $1::uuid`,
                [jobId, item.seq_index + 1],
              );
            });
            skippedAlreadyDone += 1;
            processedInCall += 1;
            return;
          }

          const projRes = await this.pool.query<{
            application_id: string;
            candidate_id: string;
            application_number: string;
            full_name: string | null;
            photo_object_key: string | null;
            photo_version: number;
            centre_code: string | null;
            centre_name: string | null;
            district_code: string | null;
            address: string | null;
            shift_code: string | null;
            exam_date: string | null;
            start_time: string | null;
            end_time: string | null;
            seat_number: number | null;
            allocation_version: number;
            is_accessible_seat: boolean;
            allocation_status: string;
          }>(
            `SELECT * FROM admit_card.card_candidate_projections WHERE application_id = $1::uuid`,
            [item.application_id],
          );

          const proj = projRes.rows[0];
          if (!proj || !proj.centre_code || proj.seat_number === null) {
            throw new Error(
              `Missing allocation projection for application ${item.application_id} in admit_card schema.`,
            );
          }

          const now = this.clock.now();
          const newCardId = crypto.randomUUID();
          const qrTokenJti = crypto.randomUUID();
          const cardNumber = formatAdmitCardNumber(proj.application_number, item.target_version);
          const { token: qrToken, signature: qrSignature } = signAdmitCardQrToken(
            {
              cardId: newCardId,
              applicationId: proj.application_id,
              cardVersion: item.target_version,
              qrTokenJti,
            },
            this.qrSecret,
          );

          const photoBuffer = await this.storage.tryDownloadPhoto(proj.photo_object_key);
          const { pdfBuffer, pdfSha256 } = await renderAdmitCardPdf({
            cardNumber,
            cardVersion: item.target_version,
            applicationNumber: proj.application_number,
            fullName: proj.full_name ?? proj.application_number,
            centreCode: proj.centre_code,
            centreName: proj.centre_name ?? proj.centre_code,
            districtCode: proj.district_code ?? 'UNKNOWN',
            address: proj.address ?? 'See Examination Portal',
            shiftCode: proj.shift_code ?? 'SHIFT-1',
            examDate: proj.exam_date ?? '2027-01-10',
            startTime: proj.start_time ?? '09:00',
            endTime: proj.end_time ?? '12:00',
            seatNumber: proj.seat_number,
            isAccessibleSeat: proj.is_accessible_seat,
            photoVersion: proj.photo_version,
            allocationVersion: Math.max(1, proj.allocation_version),
            qrToken,
            generatedAtIso: now.toISOString(),
            photoBuffer,
          });

          const pdfObjectKey = `cards/${proj.candidate_id}/${cardNumber}.pdf`;
          await this.storage.uploadPdf(pdfObjectKey, pdfBuffer, pdfSha256);

          const invalidatedKeys: string[] = [];

          await withTransaction(this.pool, async (client) => {
            // Invalidate any previous VALID card inside the same ACID transaction
            const prevValidRes = await client.query<{
              id: string;
              card_number: string;
              qr_token_jti: string;
              card_version: number;
            }>(
              `SELECT id, card_number, qr_token_jti, card_version
               FROM admit_card.admit_cards
               WHERE application_id = $1::uuid AND status = 'VALID'
               FOR UPDATE`,
              [proj.application_id],
            );

            for (const prev of prevValidRes.rows) {
              invalidatedKeys.push(`qr:card:${prev.qr_token_jti}`);
              await client.query(
                `UPDATE admit_card.admit_cards
                 SET status = 'INVALID',
                     invalidation_reason = $2,
                     replaced_by_card_id = $3::uuid,
                     invalidated_at = $4::timestamptz
                 WHERE id = $1::uuid`,
                [prev.id, item.trigger_reason, newCardId, now.toISOString()],
              );

              await enqueueOutboxEvent(client, 'admit_card', {
                aggregateType: 'AdmitCard',
                aggregateId: prev.id,
                envelope: {
                  eventId: crypto.randomUUID(),
                  eventType: EVENT_TYPES.ADMIT_CARD_INVALIDATED,
                  schemaVersion: 1,
                  occurredAt: now.toISOString(),
                  producer: 'admit-card-worker',
                  correlationId: jobId,
                  traceId: jobId,
                  idempotencyKey: `card-inv:${prev.id}`,
                  payload: {
                    cardId: prev.id,
                    cardNumber: prev.card_number,
                    applicationId: proj.application_id,
                    candidateId: proj.candidate_id,
                    reason: item.trigger_reason,
                    replacedByCardId: newCardId,
                  },
                },
              });
            }

            await client.query(
              `INSERT INTO admit_card.admit_cards (
                id, job_id, application_id, candidate_id, card_number, card_version,
                status, allocation_version, photo_version, pdf_object_key, pdf_sha256,
                qr_token_jti, qr_signature, generated_at
               ) VALUES (
                $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
                'VALID', $7, $8, $9, $10,
                $11::uuid, $12, $13::timestamptz
               )`,
              [
                newCardId,
                jobId,
                proj.application_id,
                proj.candidate_id,
                cardNumber,
                item.target_version,
                Math.max(1, proj.allocation_version),
                Math.max(1, proj.photo_version),
                pdfObjectKey,
                pdfSha256,
                qrTokenJti,
                qrSignature,
                now.toISOString(),
              ],
            );

            await enqueueOutboxEvent(client, 'admit_card', {
              aggregateType: 'AdmitCard',
              aggregateId: newCardId,
              envelope: {
                eventId: crypto.randomUUID(),
                eventType: EVENT_TYPES.ADMIT_CARD_GENERATED,
                schemaVersion: 1,
                occurredAt: now.toISOString(),
                producer: 'admit-card-worker',
                correlationId: jobId,
                traceId: jobId,
                idempotencyKey: `card-gen:${proj.application_id}:v${item.target_version}`,
                payload: {
                  cardId: newCardId,
                  cardNumber,
                  cardVersion: item.target_version,
                  applicationId: proj.application_id,
                  candidateId: proj.candidate_id,
                  pdfObjectKey,
                  pdfSha256,
                  photoVersion: proj.photo_version,
                  allocationVersion: proj.allocation_version,
                },
              },
            });

            await client.query(
              `UPDATE admit_card.admit_card_job_items
               SET status = 'DONE'
               WHERE job_id = $1::uuid AND seq_index = $2`,
              [jobId, item.seq_index],
            );

            await client.query(
              `UPDATE admit_card.admit_card_jobs
               SET generated_count = generated_count + 1,
                   last_processed_index = GREATEST(last_processed_index, $2)
               WHERE id = $1::uuid`,
              [jobId, item.seq_index + 1],
            );
          });

          // Explicit post-commit Redis invalidation (Redis is never authoritative)
          if (this.redis && invalidatedKeys.length > 0) {
            try {
              await this.redis.del(...invalidatedKeys);
            } catch (err) {
              this.logger.warn(
                { err, invalidatedKeys },
                'Post-commit QR cache invalidation failed (Postgres remains authoritative)',
              );
            }
          }

          newlyGenerated += 1;
          processedInCall += 1;
          await options?.afterItemCommit?.(processedInCall, item.seq_index + 1);

          if (
            options?.simulateCrashAfter !== undefined &&
            processedInCall >= options.simulateCrashAfter
          ) {
            throw new Error(
              `SIMULATED_WORKER_CRASH: admit-card-worker terminated after ${processedInCall} cards (job ${jobId}).`,
            );
          }
        };

        if (concurrency === 1) {
          for (const item of itemsRes.rows) {
            await processOne(item);
          }
        } else {
          for (let i = 0; i < itemsRes.rows.length; i += concurrency) {
            const chunk = itemsRes.rows.slice(i, i + concurrency);
            await Promise.all(chunk.map((item) => processOne(item)));
          }
        }
      }

      const finalRes = await this.pool.query<{ generated_count: number }>(
        `UPDATE admit_card.admit_card_jobs
         SET status = 'COMPLETED',
             completed_at = $2::timestamptz
         WHERE id = $1::uuid
         RETURNING generated_count`,
        [jobId, this.clock.now().toISOString()],
      );

      this.metrics?.eventsProcessedTotal.inc({
        service: 'admit-card-worker',
        event_type: EVENT_TYPES.ADMIT_CARD_JOB_REQUESTED,
        outcome: 'processed',
      });

      return {
        jobId,
        status: 'COMPLETED',
        generatedCount: finalRes.rows[0]?.generated_count ?? newlyGenerated,
        skippedAlreadyDone,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.startsWith('SIMULATED_WORKER_CRASH:')) {
        await this.pool.query(
          `UPDATE admit_card.admit_card_jobs SET status = 'FAILED', error_message = $2 WHERE id = $1::uuid`,
          [jobId, message],
        );
      }
      throw err;
    }
  }
}
