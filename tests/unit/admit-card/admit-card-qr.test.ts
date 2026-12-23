import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  formatAdmitCardNumber,
  signAdmitCardQrToken,
  verifyAdmitCardQrToken,
} from '@pariksha/contracts';

describe('Admit Card Unit — Admit Card QR Signing & Formatting', () => {
  const secret = 'unit-test-qr-secret-2026';

  it('signs and verifies valid QR tokens with exact payload fidelity', () => {
    const cardId = crypto.randomUUID();
    const applicationId = crypto.randomUUID();
    const qrTokenJti = crypto.randomUUID();

    const { token, signature } = signAdmitCardQrToken(
      { cardId, applicationId, cardVersion: 2, qrTokenJti },
      secret,
    );

    expect(signature.length).toBeGreaterThan(20);
    const verified = verifyAdmitCardQrToken(token, secret);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.payload).toEqual({
        version: 'v1',
        cardId,
        applicationId,
        cardVersion: 2,
        qrTokenJti,
      });
    }
  });

  it('rejects tampered payloads, wrong secrets, and malformed tokens', () => {
    const { token } = signAdmitCardQrToken(
      {
        cardId: crypto.randomUUID(),
        applicationId: crypto.randomUUID(),
        cardVersion: 1,
        qrTokenJti: crypto.randomUUID(),
      },
      secret,
    );

    expect(verifyAdmitCardQrToken(token, 'wrong-secret').valid).toBe(false);
    expect(verifyAdmitCardQrToken(token.replace('.1.', '.2.'), secret).valid).toBe(false);
    expect(verifyAdmitCardQrToken('not-a-valid-token', secret).valid).toBe(false);
  });

  it('formats versioned admit card numbers deterministically', () => {
    expect(formatAdmitCardNumber('PH2026-000009', 1)).toBe('AC-PH2026-000009-V1');
    expect(formatAdmitCardNumber('PH2026-000009', 3)).toBe('AC-PH2026-000009-V3');
  });
});
