import { describe, expect, it } from 'vitest';
import { evaluateShiftReconciliation, validateSheetImageBytes } from '@pariksha/contracts';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Scanning & Reconciliation Unit — Image Magic Bytes & 3-Way Attendance Reconciliation', () => {
  it('validates PNG, JPEG, and PDF magic bytes and rejects empty/corrupt buffers', () => {
    expect(validateSheetImageBytes(TINY_PNG)).toEqual({ valid: true, detectedType: 'image/png' });
    expect(validateSheetImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]))).toEqual({
      valid: true,
      detectedType: 'image/jpeg',
    });
    expect(validateSheetImageBytes(Buffer.from('%PDF-1.7\nhello'))).toEqual({
      valid: true,
      detectedType: 'application/pdf',
    });
    expect(validateSheetImageBytes(Buffer.alloc(0)).valid).toBe(false);
    expect(validateSheetImageBytes(Buffer.from('CORRUPT_NOT_AN_IMAGE')).valid).toBe(false);
  });

  it('evaluates RECONCILED_FINAL only when all 3-way counts match with zero open reviews', () => {
    expect(
      evaluateShiftReconciliation({
        allocatedCount: 100,
        presentCount: 92,
        absentCount: 8,
        sheetCount: 92,
        absentWithSheetCount: 0,
        openReviewCount: 0,
      }),
    ).toEqual({ state: 'RECONCILED_FINAL', mismatchCount: 0, reasons: [] });

    const disc = evaluateShiftReconciliation({
      allocatedCount: 100,
      presentCount: 90,
      absentCount: 8,
      sheetCount: 89,
      absentWithSheetCount: 1,
      openReviewCount: 2,
    });
    expect(disc.state).toBe('DISCREPANCY_REVIEW');
    expect(disc.mismatchCount).toBe(6);
    expect(disc.reasons.length).toBe(4);
  });
});
