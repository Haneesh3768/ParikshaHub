import crypto from 'node:crypto';

export interface NormalisableScoreRow {
  applicationId: string;
  candidateId: string;
  applicationNumber: string;
  shiftCode: string;
  rawScore: number;
  incorrectCount: number;
  answerKeyVersion: number;
  submittedAtIso: string;
  departmentCode?: string;
}

export interface RankedMeritRow extends NormalisableScoreRow {
  normalisedScore: string;
  normalisedNum: number;
  rank: number;
  shiftMean: number;
  shiftStd: number;
}

export interface NormalisationConfig {
  version: number;
  targetMean: number;
  targetStd: number;
}

/**
 * Pure deterministic shift-wise z-score normalisation + merit list ranking.
 * Produces byte-for-byte identical ranks and meritHash across repeated or shuffled runs.
 */
export function computeNormalisedMeritList(
  rows: readonly NormalisableScoreRow[],
  config: NormalisationConfig,
): {
  ranked: RankedMeritRow[];
  meritHash: string;
  shiftStats: Record<string, { mean: number; std: number; count: number }>;
} {
  const byShift = new Map<string, NormalisableScoreRow[]>();
  for (const r of rows) {
    const arr = byShift.get(r.shiftCode) ?? [];
    arr.push(r);
    byShift.set(r.shiftCode, arr);
  }

  const shiftStats: Record<string, { mean: number; std: number; count: number }> = {};
  for (const [shift, items] of byShift.entries()) {
    const n = items.length;
    const mean = items.reduce((s, x) => s + x.rawScore, 0) / n;
    const variance = items.reduce((s, x) => s + (x.rawScore - mean) ** 2, 0) / n;
    const std = Math.sqrt(variance);
    shiftStats[shift] = {
      mean: Number(mean.toFixed(6)),
      std: Number(std.toFixed(6)),
      count: n,
    };
  }

  const normalised: RankedMeritRow[] = rows.map((r) => {
    const stats = shiftStats[r.shiftCode]!;
    const rawNorm =
      stats.std > 1e-9
        ? config.targetMean + ((r.rawScore - stats.mean) / stats.std) * config.targetStd
        : r.rawScore;
    const normFixed = rawNorm.toFixed(4);
    return {
      ...r,
      normalisedScore: normFixed,
      normalisedNum: Number(normFixed),
      rank: 0,
      shiftMean: stats.mean,
      shiftStd: stats.std,
    };
  });

  // Strict deterministic total ordering
  normalised.sort((a, b) => {
    if (b.normalisedNum !== a.normalisedNum) return b.normalisedNum - a.normalisedNum;
    if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
    if (a.incorrectCount !== b.incorrectCount) return a.incorrectCount - b.incorrectCount;
    if (a.submittedAtIso !== b.submittedAtIso) return a.submittedAtIso < b.submittedAtIso ? -1 : 1;
    return a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0;
  });

  const hasher = crypto.createHash('sha256');
  for (let i = 0; i < normalised.length; i += 1) {
    const item = normalised[i]!;
    item.rank = i + 1;
    hasher.update(
      `${item.rank}|${item.applicationId}|${item.normalisedScore}|${item.rawScore.toFixed(2)}|${item.answerKeyVersion}|${config.version}\n`,
    );
  }

  return {
    ranked: normalised,
    meritHash: hasher.digest('hex'),
    shiftStats,
  };
}
