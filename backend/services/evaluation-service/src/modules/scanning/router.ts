import express, { type Router } from 'express';
import { z } from 'zod';
import { AttendanceStatusSchema, OmrResponsesSchema } from '@pariksha/contracts';
import type { Pool } from '@pariksha/database';
import {
  createRequireAuth,
  requireRoles,
  sendHttpError,
  type TokenVerifier,
} from '@pariksha/observability';
import { ScanningDomainError, type ScanningService } from './service.js';

const CreateBatchSchema = z.object({
  batchCode: z.string().min(3).max(60),
  centreCode: z.string().min(3).max(40),
  shiftCode: z.string().min(3).max(20),
  expectedSheets: z.number().int().min(1).max(5000),
  totalChunks: z.number().int().min(1).max(500),
});

const UploadChunkSchema = z.object({
  chunkIndex: z.number().int().min(0),
  dataBase64: z.string().min(1),
});

const UploadSheetSchema = z.object({
  sheetCode: z.string().min(3).max(60),
  applicationId: z.string().uuid(),
  candidateId: z.string().uuid(),
  shiftCode: z.string().min(3).max(20),
  mimeType: z.string().default('image/png'),
  imageBase64: z.string().min(1),
  responsesJson: OmrResponsesSchema.nullable().default(null),
  omrConfidence: z.number().min(0).max(1).nullable().default(0.98),
});

const AttendanceSchema = z.object({
  applicationId: z.string().uuid(),
  candidateId: z.string().uuid(),
  centreCode: z.string().min(3).max(40),
  shiftCode: z.string().min(3).max(20),
  status: AttendanceStatusSchema,
  source: z.string().optional(),
});

const ReconcileSchema = z.object({
  allocatedCount: z.number().int().min(0),
});

const ResolveReviewSchema = z.object({
  decision: z.enum(['ACCEPTED', 'REJECTED']),
  resolutionNote: z.string().min(3).max(500),
  resolvedResponses: OmrResponsesSchema.optional(),
});

export interface ScanningRouterDeps {
  pool: Pool;
  service: ScanningService;
  tokenVerifier: TokenVerifier;
}

export function createScanningRouter(deps: ScanningRouterDeps): Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(deps.tokenVerifier);
  const scanRoles = [
    'SUPER_ADMIN',
    'EXAM_ADMIN',
    'SCANNING_OPERATOR',
    'EVALUATION_OFFICER',
  ] as const;

  router.get(
    '/api/v1/admin/scanning/overview',
    requireAuth,
    requireRoles(...scanRoles),
    async (_req, res) => {
      const [batchesRes, reviewsRes, recRes, sheetStatsRes, sheetsRes] = await Promise.all([
        deps.pool.query(
          `SELECT * FROM scanning.scanning_batches ORDER BY created_at DESC LIMIT 30`,
        ),
        deps.pool.query(
          `SELECT m.*, s.sheet_code, s.shift_code, s.application_id, s.status AS sheet_status
         FROM scanning.manual_review_items m
         JOIN scanning.answer_sheets s ON s.id = m.sheet_id
         ORDER BY m.created_at DESC LIMIT 50`,
        ),
        deps.pool.query(`SELECT * FROM scanning.shift_reconciliations ORDER BY shift_code ASC`),
        deps.pool.query<{ status: string; cnt: string }>(
          `SELECT status, COUNT(*)::text AS cnt FROM scanning.answer_sheets GROUP BY status`,
        ),
        deps.pool.query(
          `SELECT s.id, s.sheet_code, s.application_id, s.candidate_id, s.shift_code, s.status,
                  b.centre_code, COALESCE(a.status, 'UNMARKED') AS attendance_status
           FROM scanning.answer_sheets s
           JOIN scanning.scanning_batches b ON b.id = s.batch_id
           LEFT JOIN scanning.attendance_records a ON a.application_id = s.application_id
           ORDER BY s.sheet_code ASC LIMIT 50`,
        ),
      ]);
      res.status(200).json({
        batches: batchesRes.rows,
        manualReviews: reviewsRes.rows,
        reconciliations: recRes.rows,
        sheetStatusCounts: Object.fromEntries(
          sheetStatsRes.rows.map((r) => [r.status, Number(r.cnt)]),
        ),
        sheets: sheetsRes.rows,
      });
    },
  );

  router.post(
    '/api/v1/admin/scanning/batches',
    requireAuth,
    requireRoles(...scanRoles),
    async (req, res, next) => {
      try {
        const parsed = CreateBatchSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid batch payload.',
            parsed.error.flatten(),
          );
          return;
        }
        const batch = await deps.service.createBatch(parsed.data);
        res.status(201).json({ batch });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/batches/:batchId/chunks',
    requireAuth,
    requireRoles(...scanRoles),
    async (req, res, next) => {
      try {
        const parsed = UploadChunkSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid chunk payload.');
          return;
        }
        const buf = Buffer.from(parsed.data.dataBase64, 'base64');
        const out = await deps.service.uploadChunk(
          req.params.batchId!,
          parsed.data.chunkIndex,
          buf,
        );
        res.status(200).json(out);
      } catch (err) {
        if (err instanceof ScanningDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  router.get(
    '/api/v1/admin/scanning/batches/:batchId/resume',
    requireAuth,
    requireRoles(...scanRoles),
    async (req, res, next) => {
      try {
        const state = await deps.service.getBatchResumeState(req.params.batchId!);
        res.status(200).json(state);
      } catch (err) {
        if (err instanceof ScanningDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message);
          return;
        }
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/batches/:batchId/sheets',
    requireAuth,
    requireRoles(...scanRoles),
    async (req, res, next) => {
      try {
        const parsed = UploadSheetSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid sheet payload.',
            parsed.error.flatten(),
          );
          return;
        }
        const out = await deps.service.uploadSheet({
          batchId: req.params.batchId!,
          sheetCode: parsed.data.sheetCode,
          applicationId: parsed.data.applicationId,
          candidateId: parsed.data.candidateId,
          shiftCode: parsed.data.shiftCode,
          mimeType: parsed.data.mimeType,
          imageBuffer: Buffer.from(parsed.data.imageBase64, 'base64'),
          responsesJson: parsed.data.responsesJson,
          omrConfidence: parsed.data.omrConfidence,
        });
        res.status(out.outcome === 'ACCEPTED' ? 201 : 200).json(out);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/batches/:batchId/ingest',
    requireAuth,
    requireRoles(...scanRoles),
    async (req, res, next) => {
      try {
        const out = await deps.service.enqueueBatchIngest(req.params.batchId!, {
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(202).json(out);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/reviews/:reviewId/resolve',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'),
    async (req, res, next) => {
      try {
        const parsed = ResolveReviewSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid review resolution.');
          return;
        }
        const out = await deps.service.resolveManualReview(req.params.reviewId!, parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(200).json(out);
      } catch (err) {
        if (err instanceof ScanningDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message);
          return;
        }
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/attendance',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'SCANNING_OPERATOR'),
    async (req, res, next) => {
      try {
        const parsed = AttendanceSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid attendance payload.');
          return;
        }
        const rec = await deps.service.recordAttendance(parsed.data, {
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(200).json({ attendance: rec });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scanning/reconcile/:shiftCode',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = ReconcileSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'allocatedCount is required.');
          return;
        }
        const out = await deps.service.reconcileShift(
          req.params.shiftCode!,
          parsed.data.allocatedCount,
          {
            sub: req.auth!.sub,
            role: req.auth!.role,
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
          },
        );
        res.status(out.state === 'RECONCILED_FINAL' ? 200 : 409).json(out);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
