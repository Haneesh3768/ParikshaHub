export type ScaleProfileName = 'SMOKE' | 'MEDIUM' | 'FULL';

export interface ScaleProfile {
  name: ScaleProfileName;
  candidateCount: number;
  centreCount: number;
  districtCount: number;
  shiftCount: number;
  questionsPerShift: number;
  departmentCount: number;
  batchSize: number;
}

export const SCALE_PROFILES: Record<ScaleProfileName, ScaleProfile> = {
  SMOKE: {
    name: 'SMOKE',
    candidateCount: 1_000,
    centreCount: 10,
    districtCount: 5,
    shiftCount: 3,
    questionsPerShift: 150,
    departmentCount: 10,
    batchSize: 250,
  },
  MEDIUM: {
    name: 'MEDIUM',
    candidateCount: 50_000,
    centreCount: 50,
    districtCount: 15,
    shiftCount: 3,
    questionsPerShift: 150,
    departmentCount: 25,
    batchSize: 2_000,
  },
  FULL: {
    name: 'FULL',
    candidateCount: 900_000,
    centreCount: 450,
    districtCount: 30,
    shiftCount: 3,
    questionsPerShift: 150,
    departmentCount: 40,
    batchSize: 5_000,
  },
};

export function getScaleProfile(name?: string): ScaleProfile {
  const normalized = (name ?? 'SMOKE').toUpperCase() as ScaleProfileName;
  if (normalized in SCALE_PROFILES) {
    return SCALE_PROFILES[normalized];
  }
  throw new Error(`Unsupported SCALE_PROFILE "${name}". Expected SMOKE, MEDIUM, or FULL.`);
}
