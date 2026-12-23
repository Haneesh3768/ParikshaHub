export const ROLES = [
  'CANDIDATE',
  'SUPER_ADMIN',
  'EXAM_ADMIN',
  'FINANCE_ADMIN',
  'SCANNING_OPERATOR',
  'EVALUATION_OFFICER',
  'HELPDESK_OFFICER',
  'DEPARTMENT_USER',
] as const;

export type Role = (typeof ROLES)[number];

export interface DependencyHealth {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface SystemHealthResponse {
  gateway: string;
  ready: boolean;
  scaleProfile: {
    name: string;
    candidateCount: number;
    centreCount: number;
    districtCount: number;
    shiftCount: number;
    questionsPerShift: number;
    departmentCount: number;
  };
  serverTime: string;
  correlationId?: string;
  traceId?: string;
  dependencies: {
    postgres: DependencyHealth;
    redis: DependencyHealth;
    rabbitmq: DependencyHealth;
    minio: DependencyHealth;
  };
}

export interface AuthSession {
  accessToken: string;
  claims: {
    sub: string;
    role: Role;
    candidateId?: string;
    departmentId?: string;
  };
  email?: string;
}

export interface CandidateProfileData {
  id: string;
  fullName: string;
  dob: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER';
  category: 'GEN' | 'OBC' | 'EWS' | 'SC' | 'ST';
  isPwd: boolean;
  accessibilityNeeds: {
    groundFloor?: boolean;
    scribeExtraTime?: boolean;
    notes?: string;
  };
  photoObjectKey: string | null;
  photoVersion: number;
}

export interface CandidateDocumentData {
  id: string;
  docType: 'ID_PROOF' | 'CATEGORY_CERT' | 'PWD_CERT' | 'SIGNATURE';
  objectKey: string;
  contentType: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface ApplicationData {
  id: string;
  candidateId: string;
  applicationNumber: string;
  districtPreferences: string[];
  departmentPreferences: string[];
  feeCategory: string;
  feeWaiverApplied: boolean;
  calculatedFeePaise: number;
  status: string;
  submittedAt: string | null;
  paymentIntentId: string | null;
  paymentConfirmedAt: string | null;
}

export interface PaymentTransactionData {
  id: string;
  gatewayTxId: string | null;
  eventType: string;
  receivedAt: string;
}

export interface PaymentIntentData {
  id: string;
  applicationId: string;
  candidateId: string;
  purpose: string;
  amountPaise: number;
  status: string;
  idempotencyKey: string;
  gatewayOrderId: string | null;
  paidAt: string | null;
  createdAt: string;
  transactions: PaymentTransactionData[];
}

export interface ReferenceData {
  districts: Array<{ code: string; name: string }>;
  departments: Array<{ code: string; name: string }>;
}

export interface SimulatorFailureConfig {
  outage: boolean;
  simulateOrderTimeout: boolean;
  orderTimeoutResponseDelayMs: number;
  forceOutcome: 'SUCCEEDED' | 'FAILED';
  callbackDelayMs: number;
  duplicateCallbackCount: number;
  delayedCallbackMs: number;
  sendDistinctTxDuplicate: boolean;
  sendLateReversedFailure: boolean;
}
