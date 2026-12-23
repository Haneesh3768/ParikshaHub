import { z } from 'zod';

export const EVENT_TYPES = {
  APPLICATION_SUBMITTED: 'application.submitted',
  CANDIDATE_PHOTO_UPDATED: 'candidate.photo.updated',
  PAYMENT_SUCCEEDED: 'payment.succeeded',
  PAYMENT_REFUNDED: 'payment.refunded',
  ALLOCATION_ASSIGNED: 'allocation.assigned',
  CENTRE_CANCELLED: 'centre.cancelled',
  CAPACITY_SHORTFALL_DETECTED: 'examination.capacity_shortfall.detected',
  ADMIT_CARD_JOB_REQUESTED: 'admit_card.job.requested',
  ADMIT_CARD_GENERATED: 'admit_card.generated',
  ADMIT_CARD_INVALIDATED: 'admit_card.invalidated',
  ATTENDANCE_RECORDED: 'attendance.recorded',
  ATTENDANCE_SHIFT_RECONCILED: 'attendance.shift.reconciled',
  ATTENDANCE_CORRECTED_POST_PUBLICATION: 'attendance.corrected.post_publication',
  SHEET_INGESTED: 'sheet.ingested',
  ANSWER_KEY_REVISED: 'answer_key.revised',
  OBJECTION_UPHELD: 'objection.upheld',
  SCORES_FINALIZED: 'scores.finalized',
  SCORE_ADJUSTED_POST_PUBLICATION: 'score.adjusted.post_publication',
  RESULT_PUBLISHED: 'result.published',
  RESULT_REVISED: 'result.revised',
  NOTIFICATION_FALLBACK_REQUESTED: 'notification.fallback.requested',
} as const;

export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

export const EventEnvelopeSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.string().min(1),
  schemaVersion: z.number().int().min(1),
  occurredAt: z.string().datetime(),
  producer: z.string().min(1),
  correlationId: z.string().min(1),
  traceId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  payload: z.record(z.unknown()),
});

export type EventEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>> =
  Omit<z.infer<typeof EventEnvelopeSchema>, 'payload'> & { payload: TPayload };
