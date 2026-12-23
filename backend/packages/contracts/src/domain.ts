import { z } from 'zod';

/**
 * Authoritative ParikshaHub examination marking invariants (Correction #1).
 * Stored in quarter-points (1 quarter-point = 0.25) so arithmetic is exact.
 */
export const DEFAULT_SCORING_RULE = {
  correctMarks: 1,
  incorrectMarks: -0.25,
  blankMarks: 0,
  droppedQuestionAward: 1,
  correctQuarterPoints: 4,
  incorrectQuarterPoints: -1,
  blankQuarterPoints: 0,
  droppedQuarterPoints: 4,
  questionsPerShift: 150,
} as const;

export const QuestionOptionSchema = z.enum(['A', 'B', 'C', 'D']);
export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

export const AnswerKeyEntrySchema = z.object({
  questionNumber: z.number().int().min(1).max(150),
  correctOption: QuestionOptionSchema.nullable(),
  isDropped: z.boolean().default(false),
});

export type AnswerKeyEntry = z.infer<typeof AnswerKeyEntrySchema>;

/**
 * Computes deterministic raw score using integer quarter-points before converting
 * to fixed 2-decimal precision, eliminating IEEE-754 rounding errors.
 */
export function calculateRawScore(
  keyEntries: readonly AnswerKeyEntry[],
  responses: ReadonlyMap<number, QuestionOption | null>,
): {
  rawScore: number;
  rawScoreFixed: string;
  correctCount: number;
  incorrectCount: number;
  blankCount: number;
  droppedCount: number;
} {
  let quarterPoints = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let blankCount = 0;
  let droppedCount = 0;

  for (const entry of keyEntries) {
    if (entry.isDropped) {
      quarterPoints += DEFAULT_SCORING_RULE.droppedQuarterPoints;
      droppedCount += 1;
      continue;
    }

    const answer = responses.get(entry.questionNumber) ?? null;
    if (answer === null) {
      quarterPoints += DEFAULT_SCORING_RULE.blankQuarterPoints;
      blankCount += 1;
    } else if (answer === entry.correctOption) {
      quarterPoints += DEFAULT_SCORING_RULE.correctQuarterPoints;
      correctCount += 1;
    } else {
      quarterPoints += DEFAULT_SCORING_RULE.incorrectQuarterPoints;
      incorrectCount += 1;
    }
  }

  const rawScore = quarterPoints / 4;
  return {
    rawScore,
    rawScoreFixed: rawScore.toFixed(2),
    correctCount,
    incorrectCount,
    blankCount,
    droppedCount,
  };
}

export const NOTIFICATION_DELIVERY_STATES = [
  'PENDING',
  'DISPATCHING',
  'ACCEPTED_AWAITING_DLR',
  'PROVIDER_REJECTED',
  'DISPATCH_AMBIGUOUS',
  'DELIVERED',
  'CARRIER_FAILED',
  'DLR_MISSING_UNCONFIRMED',
  'FALLBACK_TRIGGERED',
] as const;

export type NotificationDeliveryState = (typeof NOTIFICATION_DELIVERY_STATES)[number];

export const ATTENDANCE_RECONCILIATION_STATES = [
  'PENDING_CUTOFF',
  'RECONCILING',
  'DISCREPANCY_REVIEW',
  'RECONCILED_FINAL',
] as const;

export type AttendanceReconciliationState = (typeof ATTENDANCE_RECONCILIATION_STATES)[number];

export const ADMIT_CARD_STATUSES = [
  'GENERATING',
  'VALID',
  'SUPERSEDED',
  'INVALID_CENTRE_CANCELLED',
  'SUSPENDED_CAPACITY_SHORTFALL',
] as const;

export type AdmitCardStatus = (typeof ADMIT_CARD_STATUSES)[number];
