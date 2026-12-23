import { z } from 'zod';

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

export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

export const AuthClaimsSchema = z.object({
  sub: z.string().min(1),
  role: RoleSchema,
  candidateId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
  jti: z.string().min(1),
  iss: z.string().min(1),
  aud: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
});

export type AuthClaims = z.infer<typeof AuthClaimsSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    correlationId: z.string(),
    traceId: z.string(),
    details: z.unknown().optional(),
  }),
});

export type ApiError = z.infer<typeof ApiErrorSchema>;
