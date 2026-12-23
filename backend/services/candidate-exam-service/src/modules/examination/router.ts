import express, { type Router } from 'express';
import { z } from 'zod';
import type { Pool } from '@pariksha/database';
import {
  createRequireAuth,
  requireCandidateIsolation,
  requireRoles,
  sendHttpError,
  type TokenVerifier,
} from '@pariksha/observability';
import { ExaminationDomainError, type ExaminationService } from './service.js';

const SeedNetworkSchema = z.object({
  districtCount: z.number().int().min(1).max(30).default(6),
  centresPerDistrict: z.number().int().min(1).max(20).default(2),
  totalCapacityPerSlot: z.number().int().min(1).max(5000).default(100),
  accessibleCapacityPerSlot: z.number().int().min(0).max(1000).default(10),
});

const AddCentreSchema = z.object({
  centreCode: z.string().min(3).max(40),
  name: z.string().min(3).max(120),
  districtCode: z.string().min(3).max(20),
  address: z.string().min(3).max(200),
  totalCapacityPerSlot: z.number().int().min(1).max(5000),
  accessibleCapacityPerSlot: z.number().int().min(0).max(1000),
});

const SeedCandidatesSchema = z.object({
  count: z.number().int().min(1).max(900_000).default(100),
  districtCount: z.number().int().min(1).max(30).default(6),
  accessibleRatio: z.number().min(0).max(1).default(0.02),
});

const CancelCentreSchema = z.object({
  reason: z.string().min(3).max(500),
});

export interface ExaminationRouterDeps {
  examPool: Pool;
  examService: ExaminationService;
  tokenVerifier: TokenVerifier;
}

export function createExaminationModuleRouter(deps: ExaminationRouterDeps): Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(deps.tokenVerifier);

  // --- Admin Network & Capacity Management ---

  router.post(
    '/api/v1/admin/exam/seed-network',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      if (process.env.NODE_ENV === 'production') {
        sendHttpError(req, res, 404, 'NOT_FOUND', 'Seed routes are disabled in production.');
        return;
      }
      try {
        const parsed = SeedNetworkSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid network seed params.',
            parsed.error.flatten(),
          );
          return;
        }
        if (parsed.data.accessibleCapacityPerSlot > parsed.data.totalCapacityPerSlot) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'accessibleCapacityPerSlot cannot exceed totalCapacityPerSlot.',
          );
          return;
        }

        const result = await deps.examService.seedNetwork(parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/exam/centres',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = AddCentreSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid centre data.',
            parsed.error.flatten(),
          );
          return;
        }
        const centre = await deps.examService.addCentre(parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(201).json({ centre });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/api/v1/admin/exam/centres',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    async (_req, res) => {
      const centresRes = await deps.examPool.query(
        `SELECT ec.id, ec.centre_code, ec.name, ec.district_code, ec.is_active, ec.status, ec.cancelled_reason,
                COALESCE(SUM(csc.total_capacity), 0)::int AS total_capacity,
                COALESCE(SUM(csc.accessible_capacity), 0)::int AS accessible_capacity,
                COALESCE(SUM(csc.allocated_general), 0)::int AS allocated_general,
                COALESCE(SUM(csc.allocated_accessible), 0)::int AS allocated_accessible
         FROM examination.exam_centres ec
         LEFT JOIN examination.centre_shift_capacities csc ON csc.centre_id = ec.id
         GROUP BY ec.id
         ORDER BY ec.district_code ASC, ec.centre_code ASC`,
      );
      const eligibleRes = await deps.examPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM examination.eligible_candidates WHERE is_eligible = TRUE`,
      );
      res.status(200).json({
        centres: centresRes.rows,
        eligibleCount: Number(eligibleRes.rows[0]?.cnt ?? 0),
      });
    },
  );

  router.post(
    '/api/v1/admin/exam/seed-candidates',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      if (process.env.NODE_ENV === 'production') {
        sendHttpError(req, res, 404, 'NOT_FOUND', 'Seed routes are disabled in production.');
        return;
      }
      try {
        const parsed = SeedCandidatesSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid candidate seed params.',
            parsed.error.flatten(),
          );
          return;
        }
        const result = await deps.examService.seedEligibleCandidates(parsed.data);
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // --- Deterministic Allocation Runs ---

  router.post(
    '/api/v1/admin/exam/allocations/runs',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const result = await deps.examService.createInitialAllocationRun({
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(202).json(result);
      } catch (err) {
        if (err instanceof ExaminationDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  router.get(
    '/api/v1/admin/exam/allocations/runs',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    async (_req, res) => {
      const runsRes = await deps.examPool.query(
        `SELECT r.*, s.snapshot_hash, s.eligible_candidate_count
         FROM examination.allocation_runs r
         JOIN examination.allocation_input_snapshots s ON s.id = r.snapshot_id
         ORDER BY r.started_at DESC
         LIMIT 50`,
      );
      res.status(200).json({ runs: runsRes.rows });
    },
  );

  router.get(
    '/api/v1/admin/exam/allocations/runs/:runId',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    async (req, res) => {
      const runRes = await deps.examPool.query(
        `SELECT r.*, s.snapshot_hash, s.eligible_candidate_count
         FROM examination.allocation_runs r
         JOIN examination.allocation_input_snapshots s ON s.id = r.snapshot_id
         WHERE r.id = $1::uuid`,
        [req.params.runId],
      );
      if (runRes.rows.length === 0) {
        sendHttpError(req, res, 404, 'ALLOCATION_RUN_NOT_FOUND', 'Allocation run not found.');
        return;
      }
      res.status(200).json({ run: runRes.rows[0] });
    },
  );

  // --- Centre Cancellation & Capacity Shortfall Exceptions ---

  router.post(
    '/api/v1/admin/exam/centres/:centreId/cancel',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const parsed = CancelCentreSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Cancellation reason is required.');
          return;
        }
        const result = await deps.examService.cancelCentre(
          req.params.centreId!,
          parsed.data.reason,
          {
            sub: req.auth!.sub,
            role: req.auth!.role,
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
          },
        );
        res.status(202).json(result);
      } catch (err) {
        if (err instanceof ExaminationDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  router.get(
    '/api/v1/admin/exam/exceptions',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (_req, res) => {
      const exRes = await deps.examPool.query(
        `SELECT ce.*, ec.centre_code, ec.name AS centre_name
         FROM examination.capacity_exceptions ce
         JOIN examination.exam_centres ec ON ec.id = ce.cancelled_centre_id
         ORDER BY ce.created_at DESC`,
      );
      res.status(200).json({ exceptions: exRes.rows });
    },
  );

  router.post(
    '/api/v1/admin/exam/exceptions/:exceptionId/retry-reallocation',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        const result = await deps.examService.retryCapacityException(req.params.exceptionId!, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(202).json(result);
      } catch (err) {
        if (err instanceof ExaminationDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  // --- Candidate Seat Lookup (Strict BOLA Isolation) ---

  router.get(
    '/api/v1/candidates/:candidateId/allocation',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const rows = await deps.examPool.query(
        `SELECT a.id, a.application_id, a.candidate_id, a.seat_number,
                a.allocation_version, a.is_accessible_seat, a.status, a.allocated_at,
                ec.centre_code, ec.name AS centre_name, ec.district_code, ec.address,
                es.shift_code, es.exam_date, es.start_time, es.end_time
         FROM examination.allocations a
         JOIN examination.exam_centres ec ON ec.id = a.centre_id
         JOIN examination.exam_shifts es ON es.id = a.shift_id
         WHERE a.candidate_id = $1::uuid
         ORDER BY a.allocation_version DESC`,
        [req.params.candidateId],
      );
      const active = rows.rows.find((r) => r.status === 'ACTIVE') ?? null;
      res.status(200).json({
        activeAllocation: active,
        history: rows.rows,
      });
    },
  );

  return router;
}
