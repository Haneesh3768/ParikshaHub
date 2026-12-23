import path from 'node:path';
import { existsSync } from 'node:fs';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

let envLoaded = false;

/**
 * Loads the repository root .env once during local execution if present.
 */
export function loadWorkspaceEnv(startDir: string = process.cwd()): void {
  if (envLoaded) {
    return;
  }
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, '.env');
    if (existsSync(candidate)) {
      loadDotenv({ path: candidate, override: false });
      envLoaded = true;
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  envLoaded = true;
}

const booleanString = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');

function assertProductionBasePolicy(rawEnv: NodeJS.ProcessEnv): void {
  if (rawEnv.NODE_ENV !== 'production') return;

  if (rawEnv.CLOCK_MODE === 'fixed') {
    throw new Error('CLOCK_MODE=fixed is forbidden in production.');
  }
  if (rawEnv.CORS_ORIGIN?.trim() === '*') {
    throw new Error('Wildcard CORS_ORIGIN is forbidden in production.');
  }

  const devSecretPattern = /(?:^|[=:])\s*(?:dev_[^\s:&]+_change_me|change_me|changeme)(?:$|[\s&])/i;
  for (const [name, value] of Object.entries(rawEnv)) {
    if (value && devSecretPattern.test(value)) {
      throw new Error(`${name} contains a development placeholder and is forbidden in production.`);
    }
  }
}

export const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SCALE_PROFILE: z.enum(['SMOKE', 'MEDIUM', 'FULL']).default('SMOKE'),
  CLOCK_MODE: z.enum(['system', 'fixed']).default('system'),
  FIXED_CLOCK_ISO: z.string().optional(),
});

export const GatewayEnvSchema = BaseEnvSchema.extend({
  API_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.string().min(1).default('http://localhost:5173'),
  CANDIDATE_EXAM_SERVICE_URL: z.string().url().default('http://localhost:4001'),
  PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:4002'),
  EVALUATION_SERVICE_URL: z.string().url().default('http://localhost:4003'),
  RESULT_SERVICE_URL: z.string().url().default('http://localhost:4004'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:4005'),
  PAYMENT_GATEWAY_SIM_URL: z.string().url().default('http://localhost:4101'),
  SCANNING_HUB_SIM_URL: z.string().url().default('http://localhost:4102'),
  NOTIFICATION_SIM_URL: z.string().url().default('http://localhost:4103'),
  INTERNAL_SERVICE_SECRET: z.string().min(8).default('dev_internal_service_secret_change_me'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
  JWT_PRIVATE_KEY_PEM: z.string().optional(),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
  ENABLE_DEV_AUTH: booleanString.default('false'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(120),
  DATABASE_URL_HEALTH: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
  MINIO_ROOT_USER: z.string().min(1),
  MINIO_ROOT_PASSWORD: z.string().min(1),
  MINIO_REGION: z.string().default('ap-south-1'),
  MINIO_BUCKET_DOCS: z.string().default('pariksha-docs'),
  MINIO_BUCKET_CARDS: z.string().default('pariksha-cards'),
  MINIO_BUCKET_SHEETS: z.string().default('pariksha-sheets'),
}).superRefine((val, ctx) => {
  if (val.NODE_ENV === 'production') {
    if (val.ENABLE_DEV_AUTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ENABLE_DEV_AUTH'],
        message: 'ENABLE_DEV_AUTH must never be enabled in production.',
      });
    }
    if (!val.JWT_PRIVATE_KEY_PEM || !val.JWT_PUBLIC_KEY_PEM) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_PUBLIC_KEY_PEM'],
        message: 'Explicit RS256 keypair PEMs are mandatory in production.',
      });
    }
    if (
      val.CORS_ORIGIN.trim() === '*' ||
      val.CORS_ORIGIN.split(',').some((origin) => origin.trim() === '*')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ORIGIN'],
        message: 'Wildcard CORS origins are forbidden in production.',
      });
    }
  }
});

export type BaseEnv = z.infer<typeof BaseEnvSchema>;
export type GatewayEnv = z.infer<typeof GatewayEnvSchema>;

export function loadGatewayEnv(rawEnv: NodeJS.ProcessEnv = process.env): GatewayEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = GatewayEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid Gateway environment configuration: ${details}`);
  }
  return parsed.data;
}

export const CandidateExamEnvSchema = BaseEnvSchema.extend({
  CANDIDATE_EXAM_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(4001),
  DATABASE_URL_APPLICATION: z.string().min(1),
  DATABASE_URL_EXAMINATION: z.string().min(1),
  DATABASE_URL_ADMIT_CARD: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  JWKS_URL: z.string().url().default('http://localhost:4000/.well-known/jwks.json'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
  INTERNAL_SERVICE_SECRET: z.string().min(8),
  ADMIT_CARD_QR_SECRET: z.string().min(8).default('dev_admit_card_qr_secret_change_me'),
  MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
  MINIO_ROOT_USER: z.string().min(1),
  MINIO_ROOT_PASSWORD: z.string().min(1),
  MINIO_REGION: z.string().default('ap-south-1'),
  MINIO_BUCKET_DOCS: z.string().default('pariksha-docs'),
  MINIO_BUCKET_CARDS: z.string().default('pariksha-cards'),
});

export type CandidateExamEnv = z.infer<typeof CandidateExamEnvSchema>;

export function loadCandidateExamEnv(rawEnv: NodeJS.ProcessEnv = process.env): CandidateExamEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = CandidateExamEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid CandidateExamService env: ${details}`);
  }
  return parsed.data;
}

export const PaymentServiceEnvSchema = BaseEnvSchema.extend({
  PAYMENT_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(4002),
  DATABASE_URL_PAYMENT: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  JWKS_URL: z.string().url().default('http://localhost:4000/.well-known/jwks.json'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
  CANDIDATE_EXAM_SERVICE_URL: z.string().url().default('http://localhost:4001'),
  PAYMENT_GATEWAY_SIM_URL: z.string().url().default('http://localhost:4101'),
  PAYMENT_SERVICE_PUBLIC_URL: z.string().url().default('http://localhost:4002'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8),
  INTERNAL_SERVICE_SECRET: z.string().min(8),
  GATEWAY_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).default(3000),
});

export type PaymentServiceEnv = z.infer<typeof PaymentServiceEnvSchema>;

export function loadPaymentServiceEnv(rawEnv: NodeJS.ProcessEnv = process.env): PaymentServiceEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = PaymentServiceEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid PaymentService env: ${details}`);
  }
  return parsed.data;
}

export const PaymentGatewaySimEnvSchema = BaseEnvSchema.extend({
  PAYMENT_GATEWAY_SIM_PORT: z.coerce.number().int().min(1).max(65535).default(4101),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8),
  PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:4002'),
});

export type PaymentGatewaySimEnv = z.infer<typeof PaymentGatewaySimEnvSchema>;

export function loadPaymentGatewaySimEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
): PaymentGatewaySimEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = PaymentGatewaySimEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid PaymentGatewaySim env: ${details}`);
  }
  return parsed.data;
}

export const AllocationWorkerEnvSchema = BaseEnvSchema.extend({
  ALLOCATION_WORKER_METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(4201),
  DATABASE_URL_EXAMINATION: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  ALLOCATION_BATCH_SIZE: z.coerce.number().int().min(100).max(20_000).default(5_000),
});

export type AllocationWorkerEnv = z.infer<typeof AllocationWorkerEnvSchema>;

export function loadAllocationWorkerEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
): AllocationWorkerEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = AllocationWorkerEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid AllocationWorker env: ${details}`);
  }
  return parsed.data;
}

export const AdmitCardWorkerEnvSchema = BaseEnvSchema.extend({
  ADMIT_CARD_WORKER_METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(4202),
  DATABASE_URL_ADMIT_CARD: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
  MINIO_ROOT_USER: z.string().min(1),
  MINIO_ROOT_PASSWORD: z.string().min(1),
  MINIO_REGION: z.string().default('ap-south-1'),
  MINIO_BUCKET_DOCS: z.string().default('pariksha-docs'),
  MINIO_BUCKET_CARDS: z.string().default('pariksha-cards'),
  ADMIT_CARD_QR_SECRET: z.string().min(8).default('dev_admit_card_qr_secret_change_me'),
  ADMIT_CARD_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(25),
});

export type AdmitCardWorkerEnv = z.infer<typeof AdmitCardWorkerEnvSchema>;

export function loadAdmitCardWorkerEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
): AdmitCardWorkerEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = AdmitCardWorkerEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid AdmitCardWorker env: ${details}`);
  }
  return parsed.data;
}

export const EvaluationServiceEnvSchema = BaseEnvSchema.extend({
  EVALUATION_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(4003),
  DATABASE_URL_SCANNING: z.string().min(1),
  DATABASE_URL_SCORING: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  JWKS_URL: z.string().url().default('http://localhost:4000/.well-known/jwks.json'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
  MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
  MINIO_ROOT_USER: z.string().min(1),
  MINIO_ROOT_PASSWORD: z.string().min(1),
  MINIO_REGION: z.string().default('ap-south-1'),
  MINIO_BUCKET_SHEETS: z.string().default('pariksha-sheets'),
});

export type EvaluationServiceEnv = z.infer<typeof EvaluationServiceEnvSchema>;

export function loadEvaluationServiceEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
): EvaluationServiceEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = EvaluationServiceEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid EvaluationService env: ${details}`);
  }
  return parsed.data;
}

export const ScanningWorkerEnvSchema = BaseEnvSchema.extend({
  SCANNING_WORKER_METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(4203),
  DATABASE_URL_SCANNING: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
  MINIO_ROOT_USER: z.string().min(1),
  MINIO_ROOT_PASSWORD: z.string().min(1),
  MINIO_REGION: z.string().default('ap-south-1'),
  MINIO_BUCKET_SHEETS: z.string().default('pariksha-sheets'),
});

export type ScanningWorkerEnv = z.infer<typeof ScanningWorkerEnvSchema>;

export function loadScanningWorkerEnv(rawEnv: NodeJS.ProcessEnv = process.env): ScanningWorkerEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = ScanningWorkerEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid ScanningWorker env: ${details}`);
  }
  return parsed.data;
}

export const ScanningHubSimEnvSchema = BaseEnvSchema.extend({
  SCANNING_HUB_SIM_PORT: z.coerce.number().int().min(1).max(65535).default(4102),
  EVALUATION_SERVICE_URL: z.string().url().default('http://localhost:4003'),
});

export type ScanningHubSimEnv = z.infer<typeof ScanningHubSimEnvSchema>;

export function loadScanningHubSimEnv(rawEnv: NodeJS.ProcessEnv = process.env): ScanningHubSimEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = ScanningHubSimEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid ScanningHubSim env: ${details}`);
  }
  return parsed.data;
}

export const ScoringWorkerEnvSchema = BaseEnvSchema.extend({
  SCORING_WORKER_METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(4204),
  DATABASE_URL_SCORING: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  SCORING_BATCH_SIZE: z.coerce.number().int().min(100).max(25_000).default(10_000),
});

export type ScoringWorkerEnv = z.infer<typeof ScoringWorkerEnvSchema>;

export function loadScoringWorkerEnv(rawEnv: NodeJS.ProcessEnv = process.env): ScoringWorkerEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = ScoringWorkerEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid ScoringWorker env: ${details}`);
  }
  return parsed.data;
}

export const ResultServiceEnvSchema = BaseEnvSchema.extend({
  RESULT_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(4004),
  DATABASE_URL_RESULT: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  JWKS_URL: z.string().url().default('http://localhost:4000/.well-known/jwks.json'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
});

export type ResultServiceEnv = z.infer<typeof ResultServiceEnvSchema>;

export function loadResultServiceEnv(rawEnv: NodeJS.ProcessEnv = process.env): ResultServiceEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = ResultServiceEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid ResultService env: ${details}`);
  }
  return parsed.data;
}

export const NotificationServiceEnvSchema = BaseEnvSchema.extend({
  NOTIFICATION_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(4005),
  DATABASE_URL_NOTIFICATION: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  NOTIFICATION_SIM_URL: z.string().url().default('http://localhost:4103'),
  JWKS_URL: z.string().url().default('http://localhost:4000/.well-known/jwks.json'),
  JWT_ISSUER: z.string().min(1).default('pariksha-hub.gov.local'),
  JWT_AUDIENCE: z.string().min(1).default('pariksha-hub-clients'),
  JWT_PUBLIC_KEY_PEM: z.string().optional(),
});

export type NotificationServiceEnv = z.infer<typeof NotificationServiceEnvSchema>;

export function loadNotificationServiceEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
): NotificationServiceEnv {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = NotificationServiceEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid NotificationService env: ${details}`);
  }
  return parsed.data;
}

export const NotificationSimEnvSchema = BaseEnvSchema.extend({
  NOTIFICATION_SIM_PORT: z.coerce.number().int().min(1).max(65535).default(4103),
});

export function loadNotificationSimEnv(rawEnv: NodeJS.ProcessEnv = process.env) {
  loadWorkspaceEnv();
  assertProductionBasePolicy(rawEnv);
  const parsed = NotificationSimEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    throw new Error(`Invalid NotificationSim env: ${parsed.error.message}`);
  }
  return parsed.data;
}
