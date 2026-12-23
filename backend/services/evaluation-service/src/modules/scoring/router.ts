import express, { type Router } from 'express';
import { z } from 'zod';
import { AnswerKeyEntrySchema } from '@pariksha/contracts';
import type { Pool } from '@pariksha/database';
import {
  createRequireAuth,
  requireRoles,
  sendHttpError,
  type TokenVerifier,
} from '@pariksha/observability';
import { ScoringDomainError, type ScoringService } from './service.js';

const PublishKeySchema = z.object({
  shiftCode: z.string().min(3).max(20),
  keyType: z.enum(['PROVISIONAL', 'REVISED']),
  entries: z.array(AnswerKeyEntrySchema).min(1).max(150),
  notes: z.string().max(500).optional(),
});

const RunJobSchema = z.object({
  shiftCode: z.string().min(3).max(20),
  answerKeyId: z.string().uuid().optional(),
  jobMode: z.enum(['INITIAL', 'RESCORE_REVISED_KEY']).default('INITIAL'),
});

const AdjudicateSchema = z.object({
  shiftCode: z.string().min(3).max(20),
  upheldQuestions: z.array(z.number().int().min(1).max(150)).min(0),
  decisionNote: z.string().min(3).max(500),
});

export interface ScoringRouterDeps {
  pool: Pool;
  service: ScoringService;
  tokenVerifier: TokenVerifier;
  onSyncRequested?: () => Promise<number>;
}

export function createScoringRouter(deps: ScoringRouterDeps): Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(deps.tokenVerifier);
  const evalRoles = ['SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'] as const;

  router.get(
    '/api/v1/admin/scoring/overview',
    requireAuth,
    requireRoles(...evalRoles),
    async (_req, res) => {
      const [keysRes, jobsRes, objRes, scoreStatsRes] = await Promise.all([
        deps.pool.query(
          `SELECT id, shift_code, version, key_type, notes, published_by, published_at,
                jsonb_array_length(entries_json) AS question_count
         FROM scoring.answer_key_versions ORDER BY shift_code ASC, version DESC LIMIT 20`,
        ),
        deps.pool.query(`SELECT * FROM scoring.scoring_jobs ORDER BY started_at DESC LIMIT 20`),
        deps.pool.query<{ status: string; cnt: string }>(
          `SELECT status, COUNT(*)::text AS cnt FROM scoring.objections GROUP BY status`,
        ),
        deps.pool.query<{ status: string; cnt: string }>(
          `SELECT status, COUNT(*)::text AS cnt FROM scoring.candidate_scores WHERE is_active = TRUE GROUP BY status`,
        ),
      ]);
      res.status(200).json({
        answerKeys: keysRes.rows,
        jobs: jobsRes.rows,
        objectionCounts: Object.fromEntries(objRes.rows.map((r) => [r.status, Number(r.cnt)])),
        activeScoreCounts: Object.fromEntries(
          scoreStatsRes.rows.map((r) => [r.status, Number(r.cnt)]),
        ),
      });
    },
  );

  router.post(
    '/api/v1/admin/scoring/answer-keys',
    requireAuth,
    requireRoles(...evalRoles),
    async (req, res, next) => {
      try {
        const parsed = PublishKeySchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(
            req,
            res,
            400,
            'VALIDATION_ERROR',
            'Invalid answer key payload.',
            parsed.error.flatten(),
          );
          return;
        }
        const key = await deps.service.publishAnswerKey(parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(201).json(key);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scoring/jobs',
    requireAuth,
    requireRoles(...evalRoles),
    async (req, res, next) => {
      try {
        const parsed = RunJobSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid scoring job payload.');
          return;
        }
        if (deps.onSyncRequested) {
          await deps.onSyncRequested();
        }
        const job = await deps.service.createScoringJob(parsed.data, {
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(202).json(job);
      } catch (err) {
        if (err instanceof ScoringDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message);
          return;
        }
        next(err);
      }
    },
  );

  router.post(
    '/api/v1/admin/scoring/objections/adjudicate',
    requireAuth,
    requireRoles(...evalRoles),
    async (req, res, next) => {
      try {
        const parsed = AdjudicateSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid adjudication payload.');
          return;
        }
        const result = await deps.service.adjudicateObjectionsByQuestion(parsed.data, {
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
