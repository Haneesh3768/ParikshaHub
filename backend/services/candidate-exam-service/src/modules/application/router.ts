import crypto from 'node:crypto';
import express, { type Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  AccessibilityNeedsSchema,
  CandidateCategorySchema,
  DocumentTypeSchema,
  EVENT_TYPES,
  GenderSchema,
  MASTER_DEPARTMENTS,
  MASTER_DISTRICTS,
  calculateApplicationFee,
} from '@pariksha/contracts';
import type { PoolClient } from '@pariksha/database';
import {
  createRequireAuth,
  requireCandidateIsolation,
  requireInternalServiceSecret,
  requireRoles,
  sendHttpError,
  type Logger,
  type TokenVerifier,
} from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';
import type { PrismaClient } from '../../generated/prisma-application/index.js';
import { hashPassword, verifyPassword } from './password.js';
import type { ObjectStoragePort } from './storage.js';

const RegisterSchema = z.object({
  email: z.string().email().toLowerCase(),
  phone: z.string().regex(/^[0-9]{10,15}$/, 'Phone must be 10-15 digits'),
  password: z.string().min(8).max(128),
});

const LoginVerifySchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1),
});

const UpsertProfileSchema = z.object({
  fullName: z.string().min(2).max(120).trim(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'DOB must be YYYY-MM-DD'),
  gender: GenderSchema,
  category: CandidateCategorySchema,
  isPwd: z.boolean().default(false),
  accessibilityNeeds: AccessibilityNeedsSchema.default({}),
});

const validDistrictCodes = new Set<string>(MASTER_DISTRICTS.map((d) => d.code));
const validDepartmentCodes = new Set<string>(MASTER_DEPARTMENTS.map((d) => d.code));

const SubmitApplicationSchema = z.object({
  examCycleId: z.string().min(3).max(40).default('REC-2026-01'),
  districtPreferences: z
    .array(z.string())
    .length(3, 'Exactly 3 distinct district preferences are required')
    .refine((arr) => new Set(arr).size === 3, 'District preferences must be distinct')
    .refine(
      (arr) => arr.every((code) => validDistrictCodes.has(code)),
      'District preferences must match valid master district codes',
    ),
  departmentPreferences: z
    .array(z.string())
    .min(1, 'At least 1 department preference is required')
    .max(6)
    .refine((arr) => new Set(arr).size === arr.length, 'Department preferences must be distinct')
    .refine(
      (arr) => arr.every((code) => validDepartmentCodes.has(code)),
      'Department preferences must match valid master department codes',
    ),
});

const ALLOWED_IMAGE_MIME = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

const ALLOWED_DOC_MIME = new Map<string, string>([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
]);

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

export interface ApplicationRouterDeps {
  prisma: PrismaClient;
  storage: ObjectStoragePort;
  tokenVerifier: TokenVerifier;
  internalServiceSecret: string;
  clock: Clock;
  logger: Logger;
  onOutboxQueued?: () => void;
}

export function createApplicationModuleRouter(deps: ApplicationRouterDeps): Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(deps.tokenVerifier);
  const requireInternal = requireInternalServiceSecret(deps.internalServiceSecret);

  // --- Internal Endpoints (Gateway Auth & Cross-Service Authoritative Queries) ---

  router.post('/internal/auth/register', requireInternal, async (req, res) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      sendHttpError(
        req,
        res,
        400,
        'VALIDATION_ERROR',
        'Invalid registration payload.',
        parsed.error.flatten(),
      );
      return;
    }

    const { email, phone, password } = parsed.data;
    const existing = await deps.prisma.candidate.findFirst({
      where: { OR: [{ email }, { phone }] },
      select: { email: true, phone: true },
    });

    if (existing) {
      const code =
        existing.email === email ? 'EMAIL_ALREADY_REGISTERED' : 'PHONE_ALREADY_REGISTERED';
      sendHttpError(req, res, 409, code, 'Candidate with this email or phone already exists.');
      return;
    }

    const candidateId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);

    const created = await deps.prisma.$transaction(async (tx) => {
      const candidate = await tx.candidate.create({
        data: {
          id: candidateId,
          email,
          phone,
          passwordHash,
          role: 'CANDIDATE',
        },
        select: { id: true, email: true, phone: true, role: true, createdAt: true },
      });

      await tx.auditLog.create({
        data: {
          actorId: candidateId,
          actorRole: 'CANDIDATE',
          action: 'CANDIDATE_REGISTERED',
          targetType: 'Candidate',
          targetId: candidateId,
          afterDigest: { email, phone },
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
          occurredAt: deps.clock.now(),
        },
      });

      return candidate;
    });

    res.status(201).json(created);
  });

  router.post('/internal/auth/verify-credentials', requireInternal, async (req, res) => {
    const parsed = LoginVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      sendHttpError(
        req,
        res,
        400,
        'VALIDATION_ERROR',
        'Invalid login payload.',
        parsed.error.flatten(),
      );
      return;
    }

    const candidate = await deps.prisma.candidate.findUnique({
      where: { email: parsed.data.email },
      select: { id: true, email: true, phone: true, passwordHash: true, role: true },
    });

    if (!candidate || !(await verifyPassword(parsed.data.password, candidate.passwordHash))) {
      sendHttpError(req, res, 401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      return;
    }

    res.status(200).json({
      id: candidate.id,
      email: candidate.email,
      phone: candidate.phone,
      role: candidate.role,
    });
  });

  router.get('/internal/applications/:applicationId', requireInternal, async (req, res) => {
    const applicationId = req.params.applicationId;
    if (!z.string().uuid().safeParse(applicationId).success) {
      sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'applicationId must be a valid UUID.');
      return;
    }

    const application = await deps.prisma.application.findUnique({
      where: { id: applicationId },
    });

    if (!application) {
      sendHttpError(req, res, 404, 'APPLICATION_NOT_FOUND', 'Application not found.');
      return;
    }

    res.status(200).json(application);
  });

  // --- Public / Master Reference Metadata ---
  router.get('/api/v1/applications/reference-data', (_req, res) => {
    res.status(200).json({
      districts: MASTER_DISTRICTS,
      departments: MASTER_DEPARTMENTS,
      feeSchedule: {
        generalOrObcOrEwsPaise: 50_000,
        scOrStPaise: 25_000,
        pwdWaiverPaise: 0,
      },
    });
  });

  // --- Candidate Profile & Document Endpoints (Strict BOLA Isolation) ---

  router.get(
    '/api/v1/candidates/:candidateId/profile',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const candidate = await deps.prisma.candidate.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          email: true,
          phone: true,
          role: true,
          createdAt: true,
          profile: true,
          documents: true,
        },
      });

      if (!candidate) {
        sendHttpError(req, res, 404, 'CANDIDATE_NOT_FOUND', 'Candidate account not found.');
        return;
      }

      let photoUrl: string | null = null;
      if (candidate.profile?.photoObjectKey) {
        photoUrl = await deps.storage.getPresignedReadUrl(candidate.profile.photoObjectKey, 120);
      }

      res.status(200).json({
        ...candidate,
        photoUrl,
      });
    },
  );

  router.put(
    '/api/v1/candidates/:candidateId/profile',
    requireAuth,
    requireRoles('CANDIDATE'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const parsed = UpsertProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        sendHttpError(
          req,
          res,
          400,
          'VALIDATION_ERROR',
          'Invalid profile data.',
          parsed.error.flatten(),
        );
        return;
      }

      const candidateExists = await deps.prisma.candidate.findUnique({
        where: { id: candidateId },
        select: { id: true },
      });
      if (!candidateExists) {
        sendHttpError(req, res, 404, 'CANDIDATE_NOT_FOUND', 'Candidate account not found.');
        return;
      }

      const data = parsed.data;
      const dobDate = new Date(`${data.dob}T00:00:00.000Z`);

      const saved = await deps.prisma.$transaction(async (tx) => {
        const existing = await tx.candidateProfile.findUnique({ where: { candidateId } });
        const profile = existing
          ? await tx.candidateProfile.update({
              where: { candidateId },
              data: {
                fullName: data.fullName,
                dob: dobDate,
                gender: data.gender,
                category: data.category,
                isPwd: data.isPwd,
                accessibilityNeeds: data.accessibilityNeeds,
              },
            })
          : await tx.candidateProfile.create({
              data: {
                id: crypto.randomUUID(),
                candidateId,
                fullName: data.fullName,
                dob: dobDate,
                gender: data.gender,
                category: data.category,
                isPwd: data.isPwd,
                accessibilityNeeds: data.accessibilityNeeds,
              },
            });

        await tx.auditLog.create({
          data: {
            actorId: req.auth!.sub,
            actorRole: req.auth!.role,
            action: existing ? 'PROFILE_UPDATED' : 'PROFILE_CREATED',
            targetType: 'CandidateProfile',
            targetId: profile.id,
            beforeDigest: existing
              ? { category: existing.category, isPwd: existing.isPwd }
              : undefined,
            afterDigest: { category: profile.category, isPwd: profile.isPwd },
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
            occurredAt: deps.clock.now(),
          },
        });

        return profile;
      });

      res.status(200).json(saved);
    },
  );

  router.post(
    '/api/v1/candidates/:candidateId/photo',
    requireAuth,
    requireRoles('CANDIDATE'),
    requireCandidateIsolation('candidateId'),
    photoUpload.single('file'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const file = req.file;
      if (!file) {
        sendHttpError(req, res, 400, 'FILE_REQUIRED', 'Multipart form field "file" is required.');
        return;
      }

      const ext = ALLOWED_IMAGE_MIME.get(file.mimetype);
      if (!ext) {
        sendHttpError(
          req,
          res,
          400,
          'UNSUPPORTED_MEDIA_TYPE',
          'Photo must be image/jpeg, image/png, or image/webp.',
        );
        return;
      }

      const buf = file.buffer;
      const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng =
        buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isWebp =
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!isJpeg && !isPng && !isWebp) {
        sendHttpError(
          req,
          res,
          400,
          'INVALID_FILE_CONTENT',
          'Uploaded file bytes do not match a valid JPEG, PNG, or WebP image.',
        );
        return;
      }

      const existingProfile = await deps.prisma.candidateProfile.findUnique({
        where: { candidateId },
      });
      if (!existingProfile) {
        sendHttpError(
          req,
          res,
          409,
          'PROFILE_REQUIRED',
          'Complete candidate profile details before uploading photograph.',
        );
        return;
      }

      const nextVersion = existingProfile.photoVersion + 1;
      const objectKey = `candidates/${candidateId}/photo-v${nextVersion}.${ext}`;
      const uploaded = await deps.storage.uploadObject({
        key: objectKey,
        body: file.buffer,
        contentType: file.mimetype,
      });

      const eventId = crypto.randomUUID();
      const now = deps.clock.now();

      const updated = await deps.prisma.$transaction(async (tx) => {
        const profile = await tx.candidateProfile.update({
          where: { candidateId },
          data: {
            photoObjectKey: uploaded.objectKey,
            photoSha256: uploaded.sha256,
            photoVersion: nextVersion,
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: eventId,
            aggregateType: 'CandidateProfile',
            aggregateId: candidateId,
            eventType: EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
            schemaVersion: 1,
            idempotencyKey: `photo:${candidateId}:v${nextVersion}`,
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
            producer: 'application-service',
            payload: {
              candidateId,
              photoVersion: nextVersion,
              photoObjectKey: uploaded.objectKey,
              photoSha256: uploaded.sha256,
              updatedAt: now.toISOString(),
            },
            createdAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: req.auth!.sub,
            actorRole: req.auth!.role,
            action: 'CANDIDATE_PHOTO_UPDATED',
            targetType: 'CandidateProfile',
            targetId: profile.id,
            beforeDigest: { photoVersion: existingProfile.photoVersion },
            afterDigest: { photoVersion: nextVersion, photoSha256: uploaded.sha256 },
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
            occurredAt: now,
          },
        });

        return profile;
      });

      deps.onOutboxQueued?.();

      const photoUrl = await deps.storage.getPresignedReadUrl(uploaded.objectKey, 120);
      res.status(200).json({ ...updated, photoUrl });
    },
  );

  router.post(
    '/api/v1/candidates/:candidateId/documents',
    requireAuth,
    requireRoles('CANDIDATE'),
    requireCandidateIsolation('candidateId'),
    docUpload.single('file'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const file = req.file;
      if (!file) {
        sendHttpError(req, res, 400, 'FILE_REQUIRED', 'Multipart form field "file" is required.');
        return;
      }

      const parsedDocType = DocumentTypeSchema.safeParse(req.body?.docType);
      if (!parsedDocType.success) {
        sendHttpError(
          req,
          res,
          400,
          'VALIDATION_ERROR',
          'docType must be ID_PROOF, CATEGORY_CERT, PWD_CERT, or SIGNATURE.',
        );
        return;
      }

      const ext = ALLOWED_DOC_MIME.get(file.mimetype);
      if (!ext) {
        sendHttpError(
          req,
          res,
          400,
          'UNSUPPORTED_MEDIA_TYPE',
          'Document must be application/pdf, image/jpeg, or image/png.',
        );
        return;
      }

      const docType = parsedDocType.data;
      const hashPreview = crypto
        .createHash('sha256')
        .update(file.buffer)
        .digest('hex')
        .slice(0, 12);
      const objectKey = `candidates/${candidateId}/docs/${docType}-${hashPreview}.${ext}`;
      const uploaded = await deps.storage.uploadObject({
        key: objectKey,
        body: file.buffer,
        contentType: file.mimetype,
      });

      const saved = await deps.prisma.candidateDocument.upsert({
        where: { candidateId_docType: { candidateId, docType } },
        create: {
          id: crypto.randomUUID(),
          candidateId,
          docType,
          objectKey: uploaded.objectKey,
          contentType: file.mimetype,
          sha256: uploaded.sha256,
          sizeBytes: uploaded.sizeBytes,
          uploadedAt: deps.clock.now(),
        },
        update: {
          objectKey: uploaded.objectKey,
          contentType: file.mimetype,
          sha256: uploaded.sha256,
          sizeBytes: uploaded.sizeBytes,
          uploadedAt: deps.clock.now(),
        },
      });

      const downloadUrl = await deps.storage.getPresignedReadUrl(saved.objectKey, 120);
      res.status(200).json({ ...saved, downloadUrl });
    },
  );

  router.get(
    '/api/v1/candidates/:candidateId/documents/:docType/download-url',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const docType = DocumentTypeSchema.safeParse(req.params.docType);
      if (!docType.success) {
        sendHttpError(req, res, 400, 'VALIDATION_ERROR', 'Invalid document type.');
        return;
      }

      const doc = await deps.prisma.candidateDocument.findUnique({
        where: { candidateId_docType: { candidateId, docType: docType.data } },
      });
      if (!doc) {
        sendHttpError(req, res, 404, 'DOCUMENT_NOT_FOUND', 'Requested document not found.');
        return;
      }

      const url = await deps.storage.getPresignedReadUrl(doc.objectKey, 120);
      res.status(200).json({ docType: doc.docType, downloadUrl: url, expiresInSeconds: 120 });
    },
  );

  // --- Application Submission & Tracking ---

  router.get(
    '/api/v1/candidates/:candidateId/applications',
    requireAuth,
    requireRoles('CANDIDATE', 'SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const applications = await deps.prisma.application.findMany({
        where: { candidateId: req.params.candidateId! },
        orderBy: { createdAt: 'desc' },
      });
      res.status(200).json({ applications });
    },
  );

  router.post(
    '/api/v1/candidates/:candidateId/applications',
    requireAuth,
    requireRoles('CANDIDATE'),
    requireCandidateIsolation('candidateId'),
    async (req, res) => {
      const candidateId = req.params.candidateId!;
      const parsed = SubmitApplicationSchema.safeParse(req.body);
      if (!parsed.success) {
        sendHttpError(
          req,
          res,
          400,
          'VALIDATION_ERROR',
          'Invalid application payload.',
          parsed.error.flatten(),
        );
        return;
      }

      const profile = await deps.prisma.candidateProfile.findUnique({
        where: { candidateId },
      });
      if (!profile) {
        sendHttpError(
          req,
          res,
          409,
          'PROFILE_REQUIRED',
          'Profile must be completed before applying.',
        );
        return;
      }
      if (!profile.photoObjectKey) {
        sendHttpError(
          req,
          res,
          409,
          'PHOTO_REQUIRED',
          'Candidate photograph must be uploaded before applying.',
        );
        return;
      }

      const existingApp = await deps.prisma.application.findUnique({
        where: {
          candidateId_examCycleId: {
            candidateId,
            examCycleId: parsed.data.examCycleId,
          },
        },
      });

      if (existingApp) {
        res.status(200).json({ application: existingApp, alreadyExists: true });
        return;
      }

      const fee = calculateApplicationFee({
        category: profile.category as z.infer<typeof CandidateCategorySchema>,
        isPwd: profile.isPwd,
      });

      const now = deps.clock.now();
      const applicationId = crypto.randomUUID();
      const eventId = crypto.randomUUID();
      const initialStatus =
        fee.amountPaise === 0 ? 'PAYMENT_CONFIRMED' : 'SUBMITTED_PAYMENT_PENDING';

      const created = await deps.prisma.$transaction(async (tx) => {
        const seqRows = await tx.$queryRaw<Array<{ seq: bigint }>>`
          SELECT nextval('application_number_seq') AS seq
        `;
        const seqNum = Number(seqRows[0]?.seq ?? 1n);
        const applicationNumber = `PH2026-${String(seqNum).padStart(6, '0')}`;

        const app = await tx.application.create({
          data: {
            id: applicationId,
            candidateId,
            examCycleId: parsed.data.examCycleId,
            applicationNumber,
            districtPreferences: parsed.data.districtPreferences,
            departmentPreferences: parsed.data.departmentPreferences,
            accessibilitySnapshot: profile.accessibilityNeeds as object,
            feeCategory: fee.feeCategory,
            feeWaiverApplied: fee.feeWaiverApplied,
            calculatedFeePaise: fee.amountPaise,
            status: initialStatus,
            submittedAt: now,
            paymentConfirmedAt: fee.amountPaise === 0 ? now : null,
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: eventId,
            aggregateType: 'Application',
            aggregateId: applicationId,
            eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
            schemaVersion: 1,
            idempotencyKey: `app:${applicationId}`,
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
            producer: 'application-service',
            payload: {
              applicationId,
              candidateId,
              applicationNumber,
              examCycleId: parsed.data.examCycleId,
              districtPreferences: parsed.data.districtPreferences,
              departmentPreferences: parsed.data.departmentPreferences,
              accessibilitySnapshot: profile.accessibilityNeeds,
              calculatedFeePaise: fee.amountPaise,
              status: initialStatus,
              submittedAt: now.toISOString(),
            },
            createdAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: req.auth!.sub,
            actorRole: req.auth!.role,
            action: 'APPLICATION_SUBMITTED',
            targetType: 'Application',
            targetId: applicationId,
            afterDigest: {
              applicationNumber,
              status: initialStatus,
              calculatedFeePaise: fee.amountPaise,
            },
            correlationId: req.correlationId ?? 'unknown',
            traceId: req.traceId ?? 'unknown',
            occurredAt: now,
          },
        });

        return app;
      });

      deps.onOutboxQueued?.();
      res.status(201).json({ application: created, alreadyExists: false });
    },
  );

  router.get(
    '/api/v1/admin/applications',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN', 'FINANCE_ADMIN', 'HELPDESK_OFFICER'),
    async (req, res) => {
      const limit = Math.min(Number(req.query.limit ?? 50), 200);
      const applications = await deps.prisma.application.findMany({
        take: Number.isFinite(limit) && limit > 0 ? limit : 50,
        orderBy: { createdAt: 'desc' },
        include: {
          candidate: {
            select: { email: true, phone: true },
          },
        },
      });
      res.status(200).json({ applications });
    },
  );

  return router;
}

/**
 * Handles payment.succeeded events inside IdempotentConsumer's local ACID transaction.
 */
export async function handlePaymentSucceededEvent(
  txClient: PoolClient,
  payload: Record<string, unknown>,
  trace: { correlationId: string; traceId: string },
  clock: Clock,
): Promise<void> {
  const purpose = payload.purpose;
  if (purpose !== 'APPLICATION_FEE') {
    return;
  }

  const applicationId = String(payload.applicationId ?? '');
  const paymentIntentId = String(payload.paymentIntentId ?? '');
  const paidAtIso = typeof payload.paidAt === 'string' ? payload.paidAt : clock.now().toISOString();

  if (!applicationId || !paymentIntentId) {
    throw new Error('payment.succeeded payload missing applicationId or paymentIntentId');
  }

  const updated = await txClient.query<{ id: string; status: string }>(
    `UPDATE application.applications
     SET status = 'PAYMENT_CONFIRMED',
         payment_intent_id = $2::uuid,
         payment_confirmed_at = $3::timestamptz,
         updated_at = NOW()
     WHERE id = $1::uuid
       AND status IN ('SUBMITTED_PAYMENT_PENDING', 'PAYMENT_FAILED')
     RETURNING id, status`,
    [applicationId, paymentIntentId, paidAtIso],
  );

  if ((updated.rowCount ?? 0) > 0) {
    await txClient.query(
      `INSERT INTO application.audit_logs (
        actor_id, actor_role, action, target_type, target_id,
        after_digest, correlation_id, trace_id, occurred_at
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
      [
        'payment-service',
        'SYSTEM_EVENT',
        'APPLICATION_PAYMENT_CONFIRMED',
        'Application',
        applicationId,
        JSON.stringify({ paymentIntentId, paidAt: paidAtIso }),
        trace.correlationId,
        trace.traceId,
        clock.now().toISOString(),
      ],
    );
  }
}
