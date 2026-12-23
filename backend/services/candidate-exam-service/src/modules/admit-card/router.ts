import express, { type Router } from 'express';
import { z } from 'zod';
import { signAdmitCardQrToken } from '@pariksha/contracts';
import type { AdmitCardStorage } from '@pariksha/object-storage';
import type { Pool } from '@pariksha/database';
import {
  createRequireAuth,
  requireCandidateIsolation,
  requireRoles,
  sendHttpError,
  type TokenVerifier,
} from '@pariksha/observability';
import { AdmitCardDomainError, type AdmitCardService } from './service.js';

const VerifyQrSchema = z.object({
  qrToken: z.string().min(10).max(500),
});

export interface AdmitCardRouterDeps {
  cardPool: Pool;
  cardService: AdmitCardService;
  cardStorage: AdmitCardStorage;
  qrSecret: string;
  tokenVerifier: TokenVerifier;
  onSyncRequested?: () => Promise<number>;
}

export function createAdmitCardModuleRouter(deps: AdmitCardRouterDeps): Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(deps.tokenVerifier);

  // --- Admin Admit Card Operations ---

  router.post(
    '/api/v1/admin/admit-cards/jobs/bulk',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (req, res, next) => {
      try {
        // Refresh projections before enqueueing so newly allocated candidates are included immediately
        if (deps.onSyncRequested) {
          await deps.onSyncRequested();
        }
        const job = await deps.cardService.createBulkGenerationJob({
          sub: req.auth!.sub,
          role: req.auth!.role,
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        });
        res.status(202).json(job);
      } catch (err) {
        if (err instanceof AdmitCardDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  router.get(
    '/api/v1/admin/admit-cards/overview',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    async (_req, res) => {
      const [statsRes, jobsRes, cardsRes] = await Promise.all([
        deps.cardPool.query<{
          projections: string;
          valid_cards: string;
          invalid_cards: string;
          suspended_cards: string;
          downloads: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM admit_card.card_candidate_projections WHERE allocation_status = 'ACTIVE') AS projections,
             (SELECT COUNT(*)::text FROM admit_card.admit_cards WHERE status = 'VALID') AS valid_cards,
             (SELECT COUNT(*)::text FROM admit_card.admit_cards WHERE status = 'INVALID') AS invalid_cards,
             (SELECT COUNT(*)::text FROM admit_card.admit_cards WHERE status = 'SUSPENDED_CAPACITY_SHORTFALL') AS suspended_cards,
             COALESCE((SELECT SUM(download_count)::text FROM admit_card.admit_cards), '0') AS downloads`,
        ),
        deps.cardPool.query(
          `SELECT * FROM admit_card.admit_card_jobs ORDER BY priority DESC, started_at DESC LIMIT 30`,
        ),
        deps.cardPool.query(
          `SELECT c.id, c.card_number, c.card_version, c.status, c.invalidation_reason,
                  c.allocation_version, c.photo_version, c.download_count, c.generated_at,
                  c.invalidated_at, p.application_number, p.full_name, p.centre_code, p.seat_number
           FROM admit_card.admit_cards c
           LEFT JOIN admit_card.card_candidate_projections p ON p.application_id = c.application_id
           ORDER BY c.generated_at DESC
           LIMIT 50`,
        ),
      ]);

      const s = statsRes.rows[0];
      res.status(200).json({
        stats: {
          allocatedProjections: Number(s?.projections ?? 0),
          validCards: Number(s?.valid_cards ?? 0),
          invalidCards: Number(s?.invalid_cards ?? 0),
          suspendedCards: Number(s?.suspended_cards ?? 0),
          totalDownloads: Number(s?.downloads ?? 0),
        },
        jobs: jobsRes.rows,
        recentCards: cardsRes.rows,
      });
    },
  );

  // --- Authoritative QR Verification (Postgres Source of Truth) ---

  router.post(
    '/api/v1/admit-cards/verify',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER', 'SCANNING_OPERATOR'),
    async (req, res, next) => {
      try {
        const parsed = VerifyQrSchema.safeParse(req.body);
        if (!parsed.success) {
          sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'qrToken is required.');
          return;
        }
        const verification = await deps.cardService.verifyQrToken(parsed.data.qrToken);
        res.status(200).json(verification);
      } catch (err) {
        if (err instanceof AdmitCardDomainError) {
          sendHttpError(req, res, err.status, err.code, err.message, err.details);
          return;
        }
        next(err);
      }
    },
  );

  // --- Candidate Admit Card Lookup & Streaming PDF Download (Strict BOLA Isolation) ---

  router.get(
    '/api/v1/candidates/:candidateId/admit-cards',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const cardsRes = await deps.cardPool.query<{
        id: string;
        application_id: string;
        card_number: string;
        card_version: number;
        status: string;
        invalidation_reason: string | null;
        replaced_by_card_id: string | null;
        allocation_version: number;
        photo_version: number;
        pdf_sha256: string;
        qr_token_jti: string;
        download_count: number;
        last_downloaded_at: Date | null;
        generated_at: Date;
        invalidated_at: Date | null;
      }>(
        `SELECT id, application_id, card_number, card_version, status,
                invalidation_reason, replaced_by_card_id, allocation_version, photo_version,
                pdf_sha256, qr_token_jti, download_count, last_downloaded_at,
                generated_at, invalidated_at
         FROM admit_card.admit_cards
         WHERE candidate_id = $1::uuid
         ORDER BY card_version DESC`,
        [req.params.candidateId],
      );

      const cards = cardsRes.rows.map((c) => {
        const { token } = signAdmitCardQrToken(
          {
            cardId: c.id,
            applicationId: c.application_id,
            cardVersion: c.card_version,
            qrTokenJti: c.qr_token_jti,
          },
          deps.qrSecret,
        );
        return {
          ...c,
          qrToken: token,
        };
      });

      res.status(200).json({
        activeCard: cards.find((c) => c.status === 'VALID') ?? null,
        history: cards,
      });
    },
  );

  router.get(
    '/api/v1/candidates/:candidateId/admit-cards/:cardId/download',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res, next) => {
      try {
        const cardRes = await deps.cardPool.query<{
          id: string;
          card_number: string;
          pdf_object_key: string;
          status: string;
        }>(
          `SELECT id, card_number, pdf_object_key, status
           FROM admit_card.admit_cards
           WHERE id = $1::uuid AND candidate_id = $2::uuid`,
          [req.params.cardId, req.params.candidateId],
        );

        const card = cardRes.rows[0];
        if (!card) {
          sendHttpError(
            req,
            res,
            404,
            'ADMIT_CARD_NOT_FOUND',
            'Admit card not found for candidate.',
          );
          return;
        }
        if (card.status !== 'VALID') {
          sendHttpError(
            req,
            res,
            409,
            'ADMIT_CARD_NOT_VALID',
            `Admit card cannot be downloaded while status is ${card.status}.`,
          );
          return;
        }

        const pdfBuffer = await deps.cardStorage.downloadPdf(card.pdf_object_key);
        await deps.cardPool.query(
          `UPDATE admit_card.admit_cards
           SET download_count = download_count + 1,
               last_downloaded_at = NOW()
           WHERE id = $1::uuid`,
          [card.id],
        );
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${card.card_number}.pdf"`);
        res.setHeader('X-Admit-Card-Status', card.status);
        res.status(200).send(pdfBuffer);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
