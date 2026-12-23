import { z } from 'zod';

export const CANDIDATE_CATEGORIES = ['GEN', 'OBC', 'EWS', 'SC', 'ST'] as const;
export const CandidateCategorySchema = z.enum(CANDIDATE_CATEGORIES);
export type CandidateCategory = z.infer<typeof CandidateCategorySchema>;

export const GENDER_VALUES = ['MALE', 'FEMALE', 'OTHER'] as const;
export const GenderSchema = z.enum(GENDER_VALUES);
export type Gender = z.infer<typeof GenderSchema>;

export const DOCUMENT_TYPES = ['ID_PROOF', 'CATEGORY_CERT', 'PWD_CERT', 'SIGNATURE'] as const;
export const DocumentTypeSchema = z.enum(DOCUMENT_TYPES);
export type DocumentType = z.infer<typeof DocumentTypeSchema>;

export const APPLICATION_STATUSES = [
  'DRAFT',
  'SUBMITTED_PAYMENT_PENDING',
  'PAYMENT_CONFIRMED',
  'PAYMENT_FAILED',
  'CANCELLED',
] as const;
export const ApplicationStatusSchema = z.enum(APPLICATION_STATUSES);
export type ApplicationStatus = z.infer<typeof ApplicationStatusSchema>;

export const AccessibilityNeedsSchema = z.object({
  groundFloor: z.boolean().default(false),
  scribeExtraTime: z.boolean().default(false),
  notes: z.string().max(300).optional(),
});
export type AccessibilityNeeds = z.infer<typeof AccessibilityNeedsSchema>;

export const MASTER_DISTRICTS = Array.from({ length: 30 }, (_, idx) => {
  const num = String(idx + 1).padStart(2, '0');
  const named = [
    'Central Capital',
    'North Ridge',
    'South Plains',
    'East Valley',
    'West Coast',
    'River Basin',
  ][idx];
  return {
    code: `DIST-${num}`,
    name: named ?? `District ${num}`,
  };
});

export const MASTER_DEPARTMENTS = [
  { code: 'DEPT-01', name: 'Home & Internal Affairs' },
  { code: 'DEPT-02', name: 'Revenue & Taxation' },
  { code: 'DEPT-03', name: 'Public Works & Infrastructure' },
  { code: 'DEPT-04', name: 'Health & Family Welfare' },
  { code: 'DEPT-05', name: 'Education & Skill Development' },
  { code: 'DEPT-06', name: 'Transport & Highways' },
] as const;

export const FEE_RULES = {
  GENERAL_PAISE: 50_000, // INR 500.00
  CONCESSIONAL_PAISE: 25_000, // INR 250.00 (SC / ST)
  WAIVED_PAISE: 0, // PwD or explicit fee waiver
} as const;

export interface FeeCalculationResult {
  amountPaise: number;
  feeCategory: string;
  feeWaiverApplied: boolean;
}

/**
 * Deterministic server-side examination fee calculator (Workflow #5).
 */
export function calculateApplicationFee(input: {
  category: CandidateCategory;
  isPwd: boolean;
}): FeeCalculationResult {
  if (input.isPwd) {
    return {
      amountPaise: FEE_RULES.WAIVED_PAISE,
      feeCategory: 'PWD_WAIVER',
      feeWaiverApplied: true,
    };
  }
  if (input.category === 'SC' || input.category === 'ST') {
    return {
      amountPaise: FEE_RULES.CONCESSIONAL_PAISE,
      feeCategory: `${input.category}_CONCESSIONAL`,
      feeWaiverApplied: false,
    };
  }
  return {
    amountPaise: FEE_RULES.GENERAL_PAISE,
    feeCategory: `${input.category}_STANDARD`,
    feeWaiverApplied: false,
  };
}

export const PAYMENT_PURPOSES = ['APPLICATION_FEE', 'OBJECTION_FEE'] as const;
export const PaymentPurposeSchema = z.enum(PAYMENT_PURPOSES);
export type PaymentPurpose = z.infer<typeof PaymentPurposeSchema>;

export const PAYMENT_INTENT_STATUSES = [
  'INITIATED',
  'PENDING_GATEWAY',
  'SUCCEEDED',
  'FAILED',
  'REFUNDED',
] as const;
export const PaymentIntentStatusSchema = z.enum(PAYMENT_INTENT_STATUSES);
export type PaymentIntentStatus = z.infer<typeof PaymentIntentStatusSchema>;

export const REFUND_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED'] as const;
export const RefundStatusSchema = z.enum(REFUND_STATUSES);
export type RefundStatus = z.infer<typeof RefundStatusSchema>;
