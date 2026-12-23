import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeNormalisedMeritList } from '@pariksha/contracts';

describe('Results & Merit Unit — Shift-Wise Normalisation & Deterministic Merit Ranking', () => {
  it('produces identical ranks and meritHash regardless of input order and handles zero-std shifts', () => {
    const base = [
      {
        applicationId: crypto.randomUUID(),
        candidateId: crypto.randomUUID(),
        applicationNumber: 'A1',
        shiftCode: 'SHIFT-1',
        rawScore: 80,
        incorrectCount: 4,
        answerKeyVersion: 1,
        submittedAtIso: '2026-12-01T09:00:00.000Z',
      },
      {
        applicationId: crypto.randomUUID(),
        candidateId: crypto.randomUUID(),
        applicationNumber: 'A2',
        shiftCode: 'SHIFT-1',
        rawScore: 60,
        incorrectCount: 8,
        answerKeyVersion: 1,
        submittedAtIso: '2026-12-01T09:01:00.000Z',
      },
      {
        applicationId: crypto.randomUUID(),
        candidateId: crypto.randomUUID(),
        applicationNumber: 'B1',
        shiftCode: 'SHIFT-2',
        rawScore: 70,
        incorrectCount: 5,
        answerKeyVersion: 1,
        submittedAtIso: '2026-12-01T09:02:00.000Z',
      },
    ];

    const run1 = computeNormalisedMeritList(base, { version: 1, targetMean: 50, targetStd: 10 });
    const run2 = computeNormalisedMeritList([...base].reverse(), {
      version: 1,
      targetMean: 50,
      targetStd: 10,
    });

    expect(run1.meritHash).toBe(run2.meritHash);
    expect(run1.ranked.map((r) => r.applicationNumber)).toEqual(
      run2.ranked.map((r) => r.applicationNumber),
    );
    // Single-item shift has std=0 -> keeps rawScore cleanly (70.0000)
    const b1 = run1.ranked.find((r) => r.applicationNumber === 'B1')!;
    expect(b1.normalisedScore).toBe('70.0000');
  });
});
