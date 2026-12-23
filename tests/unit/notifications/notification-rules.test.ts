import { describe, expect, it } from 'vitest';
import {
  canResendSameChannel,
  planNotificationCapacity,
  shouldFallbackToWhatsApp,
} from '@pariksha/contracts';

describe('Notifications Unit — Notification Throughput Gap & Delivery Semantics', () => {
  it('models 900,000 SMS at 100/s as 150 minutes (Correction #2) and proves sharded pool meets 30-min SLA', () => {
    const single = planNotificationCapacity({
      totalRecipients: 900_000,
      smsRatePerProviderPerSec: 100,
      smsProviderCount: 1,
      whatsappRatePerSec: 0,
      targetSlaMinutes: 30,
    });
    expect(single.smsOnlySingleProviderMinutes).toBe(150);
    expect(single.meetsSla).toBe(false);
    expect(single.recommendedSmsProviders).toBe(5);

    const sharded = planNotificationCapacity({
      totalRecipients: 900_000,
      smsRatePerProviderPerSec: 100,
      smsProviderCount: 5,
      whatsappRatePerSec: 0,
      targetSlaMinutes: 30,
    });
    expect(sharded.projectedMinutes).toBe(30);
    expect(sharded.meetsSla).toBe(true);
  });

  it('forbids resending SMS once accepted or ambiguous (Correction #3)', () => {
    expect(canResendSameChannel('PENDING')).toBe(true);
    expect(canResendSameChannel('ACCEPTED_AWAITING_DLR')).toBe(false);
    expect(canResendSameChannel('DISPATCH_AMBIGUOUS')).toBe(false);
    expect(canResendSameChannel('DLR_MISSING_UNCONFIRMED')).toBe(false);

    expect(shouldFallbackToWhatsApp('DLR_MISSING_UNCONFIRMED')).toBe(true);
    expect(shouldFallbackToWhatsApp('CARRIER_FAILED')).toBe(true);
    expect(shouldFallbackToWhatsApp('PROVIDER_REJECTED')).toBe(true);
    expect(shouldFallbackToWhatsApp('DELIVERED')).toBe(false);
  });
});
