import { z } from 'zod';

export const ALLOCATION_RUN_MODES = ['FULL_INITIAL', 'INCREMENTAL_REALLOCATION'] as const;
export const AllocationRunModeSchema = z.enum(ALLOCATION_RUN_MODES);
export type AllocationRunMode = z.infer<typeof AllocationRunModeSchema>;

export const ALLOCATION_RUN_STATUSES = [
  'PENDING',
  'RUNNING',
  'VALIDATING',
  'COMPLETED',
  'FAILED',
] as const;
export type AllocationRunStatus = (typeof ALLOCATION_RUN_STATUSES)[number];

export const ALLOCATION_STATUSES = [
  'ACTIVE',
  'REALLOCATION_REQUIRED',
  'REALLOCATED_SUPERSEDED',
  'SUSPENDED_CAPACITY_SHORTFALL',
  'CANCELLED',
] as const;
export type AllocationStatus = (typeof ALLOCATION_STATUSES)[number];

export const CAPACITY_EXCEPTION_STATUSES = ['OPEN', 'RESOLVED'] as const;
export type CapacityExceptionStatus = (typeof CAPACITY_EXCEPTION_STATUSES)[number];

export const FULL_DISTRICTS = Array.from({ length: 30 }, (_, idx) => {
  const num = String(idx + 1).padStart(2, '0');
  return {
    code: `DIST-${num}`,
    name: `District ${num}`,
    regionOrder: idx + 1,
  };
});
