import crypto from 'node:crypto';
import { z } from 'zod';

export const AdmitCardLifecycleStatusSchema = z.enum([
  'VALID',
  'INVALID',
  'SUSPENDED_CAPACITY_SHORTFALL',
]);
export type AdmitCardLifecycleStatus = z.infer<typeof AdmitCardLifecycleStatusSchema>;

export const AdmitCardJobModeSchema = z.enum([
  'BULK_INITIAL',
  'URGENT_PHOTO',
  'CENTRE_REALLOCATION',
]);
export type AdmitCardJobMode = z.infer<typeof AdmitCardJobModeSchema>;

export interface AdmitCardQrPayload {
  version: 'v1';
  cardId: string;
  applicationId: string;
  cardVersion: number;
  qrTokenJti: string;
}

/**
 * Signs an admit-card QR token using HMAC-SHA256.
 * Format: v1.<cardId>.<applicationId>.<cardVersion>.<qrTokenJti>.<sigBase64Url>
 */
export function signAdmitCardQrToken(
  payload: Omit<AdmitCardQrPayload, 'version'>,
  secret: string,
): { token: string; signature: string } {
  const body = `v1.${payload.cardId}.${payload.applicationId}.${payload.cardVersion}.${payload.qrTokenJti}`;
  const signature = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return { token: `${body}.${signature}`, signature };
}

/**
 * Constant-time verification of a scanned admit-card QR token.
 * Rejects tampered payloads, wrong versions, or malformed tokens before hitting DB.
 */
export function verifyAdmitCardQrToken(
  token: string,
  secret: string,
): { valid: true; payload: AdmitCardQrPayload } | { valid: false; reason: string } {
  const parts = token.trim().split('.');
  if (parts.length !== 6) {
    return { valid: false, reason: 'MALFORMED_QR_TOKEN' };
  }
  const [version, cardId, applicationId, cardVersionStr, qrTokenJti, providedSig] = parts;
  if (
    version !== 'v1' ||
    !cardId ||
    !applicationId ||
    !cardVersionStr ||
    !qrTokenJti ||
    !providedSig
  ) {
    return { valid: false, reason: 'INVALID_QR_FIELDS' };
  }
  const cardVersion = Number(cardVersionStr);
  if (!Number.isInteger(cardVersion) || cardVersion < 1) {
    return { valid: false, reason: 'INVALID_CARD_VERSION' };
  }

  const body = `${version}.${cardId}.${applicationId}.${cardVersion}.${qrTokenJti}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');

  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const providedBuf = Buffer.from(providedSig, 'utf8');
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { valid: false, reason: 'INVALID_QR_SIGNATURE' };
  }

  return {
    valid: true,
    payload: {
      version: 'v1',
      cardId,
      applicationId,
      cardVersion,
      qrTokenJti,
    },
  };
}

export function formatAdmitCardNumber(applicationNumber: string, cardVersion: number): string {
  return `AC-${applicationNumber}-V${cardVersion}`;
}
