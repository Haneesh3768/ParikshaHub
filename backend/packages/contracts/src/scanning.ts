import crypto from 'node:crypto';
import { z } from 'zod';
import { QuestionOptionSchema } from './domain.js';

export const AttendanceStatusSchema = z.enum(['PRESENT', 'ABSENT']);
export type AttendanceStatus = z.infer<typeof AttendanceStatusSchema>;

export const ScanningSheetStatusSchema = z.enum([
  'PENDING_INGEST',
  'INGESTED',
  'DUPLICATE_IGNORED',
  'UNREADABLE_REVIEW',
  'CORRUPT_REVIEW',
  'FLAGGED_ABSENT',
  'REJECTED_INVALID',
]);
export type ScanningSheetStatus = z.infer<typeof ScanningSheetStatusSchema>;

export const ManualReviewReasonSchema = z.enum([
  'UNREADABLE_OMR',
  'CORRUPT_IMAGE',
  'INVALID_FORMAT',
  'ATTENDANCE_MISMATCH',
]);
export type ManualReviewReason = z.infer<typeof ManualReviewReasonSchema>;

export const OmrResponsesSchema = z.record(z.string(), QuestionOptionSchema.nullable());
export type OmrResponses = z.infer<typeof OmrResponsesSchema>;

export function computeSha256Hex(buffer: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Validates raw uploaded answer-sheet bytes strictly by magic bytes (PNG / JPEG / PDF)
 * rather than trusting client-supplied MIME headers.
 */
export function validateSheetImageBytes(
  buffer: Buffer,
):
  | { valid: true; detectedType: 'image/png' | 'image/jpeg' | 'application/pdf' }
  | { valid: false; reason: 'EMPTY_FILE' | 'CORRUPT_OR_UNSUPPORTED_MAGIC_BYTES' } {
  if (!buffer || buffer.length < 8) {
    return { valid: false, reason: 'EMPTY_FILE' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, detectedType: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, detectedType: 'image/jpeg' };
  }
  // PDF: %PDF-
  if (buffer.subarray(0, 5).toString('utf8') === '%PDF-') {
    return { valid: true, detectedType: 'application/pdf' };
  }
  return { valid: false, reason: 'CORRUPT_OR_UNSUPPORTED_MAGIC_BYTES' };
}

/**
 * Pure 3-way attendance reconciliation evaluator (Correction #6).
 */
export function evaluateShiftReconciliation(input: {
  allocatedCount: number;
  presentCount: number;
  absentCount: number;
  sheetCount: number;
  absentWithSheetCount: number;
  openReviewCount: number;
}): {
  state: 'RECONCILED_FINAL' | 'DISCREPANCY_REVIEW';
  mismatchCount: number;
  reasons: string[];
} {
  const reasons: string[] = [];
  let mismatchCount = 0;

  const unaccounted = Math.abs(input.allocatedCount - (input.presentCount + input.absentCount));
  if (unaccounted > 0) {
    mismatchCount += unaccounted;
    reasons.push(
      `Attendance incomplete: ${unaccounted} allocated candidates missing PRESENT/ABSENT mark.`,
    );
  }
  if (input.absentWithSheetCount > 0) {
    mismatchCount += input.absentWithSheetCount;
    reasons.push(`${input.absentWithSheetCount} sheet(s) belong to candidates marked ABSENT.`);
  }
  if (input.sheetCount !== input.presentCount) {
    const delta = Math.abs(input.sheetCount - input.presentCount);
    mismatchCount += delta;
    reasons.push(
      `Sheet count (${input.sheetCount}) differs from PRESENT count (${input.presentCount}).`,
    );
  }
  if (input.openReviewCount > 0) {
    mismatchCount += input.openReviewCount;
    reasons.push(`${input.openReviewCount} manual review item(s) remain OPEN.`);
  }

  return {
    state: mismatchCount === 0 ? 'RECONCILED_FINAL' : 'DISCREPANCY_REVIEW',
    mismatchCount,
    reasons,
  };
}
