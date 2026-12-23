import type { NotificationDeliveryState } from './domain.js';

export type NotificationChannel = 'SMS' | 'WHATSAPP';

export interface CapacityPlanInput {
  totalRecipients: number;
  smsRatePerProviderPerSec: number;
  smsProviderCount: number;
  whatsappRatePerSec: number;
  targetSlaMinutes: number;
}

export interface CapacityPlanResult {
  smsOnlySingleProviderMinutes: number;
  smsPoolRatePerSec: number;
  combinedRatePerSec: number;
  projectedMinutes: number;
  meetsSla: boolean;
  recommendedSmsProviders: number;
}

/**
 * Models Correction #2: 900,000 SMS at 100/s takes 150 minutes (not 30!).
 * Explicitly computes provider sharding / WhatsApp parallel capacity needed.
 */
export function planNotificationCapacity(input: CapacityPlanInput): CapacityPlanResult {
  const smsOnlySingleProviderMinutes = Number(
    (input.totalRecipients / input.smsRatePerProviderPerSec / 60).toFixed(2),
  );
  const smsPoolRatePerSec = input.smsRatePerProviderPerSec * Math.max(1, input.smsProviderCount);
  const combinedRatePerSec = smsPoolRatePerSec + Math.max(0, input.whatsappRatePerSec);
  const projectedMinutes = Number((input.totalRecipients / combinedRatePerSec / 60).toFixed(2));
  const targetRatePerSec = input.totalRecipients / (input.targetSlaMinutes * 60);
  const remainingForSms = Math.max(0, targetRatePerSec - Math.max(0, input.whatsappRatePerSec));
  const recommendedSmsProviders = Math.max(
    1,
    Math.ceil(remainingForSms / input.smsRatePerProviderPerSec),
  );
  return {
    smsOnlySingleProviderMinutes,
    smsPoolRatePerSec,
    combinedRatePerSec,
    projectedMinutes,
    meetsSla: projectedMinutes <= input.targetSlaMinutes,
    recommendedSmsProviders,
  };
}

/**
 * Correction #3: Never re-dispatch SMS once accepted or ambiguous.
 * Only status polling and fallback to WhatsApp are permitted.
 */
export function canResendSameChannel(state: NotificationDeliveryState): boolean {
  return state === 'PENDING';
}

export function shouldFallbackToWhatsApp(state: NotificationDeliveryState): boolean {
  return (
    state === 'PROVIDER_REJECTED' ||
    state === 'CARRIER_FAILED' ||
    state === 'DLR_MISSING_UNCONFIRMED'
  );
}
