import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import { SystemClock } from '@pariksha/shared-config';
import {
  NotificationEngine,
  type NotificationProviderPort,
} from '../../backend/services/notification-service/src/notification-engine.js';

const NOTIF_DB_URL =
  process.env.DATABASE_URL_NOTIFICATION ??
  'postgresql://svc_notification:dev_notif_change_me@localhost:5433/pariksha_hub?schema=notification';

describe('Scenario 13 — Rate-Limited SMS With 2% Silent Drops Falls Back to WhatsApp With Zero Duplicate SMS', () => {
  const pool = createPgPool(NOTIF_DB_URL, 10);
  const clock = new SystemClock();

  const smsSends = new Map<string, number>();
  const droppedKeys = new Set<string>();
  const waSends = new Map<string, number>();

  const mockProvider: NotificationProviderPort = {
    async sendSms({ idempotencyKey }) {
      const count = (smsSends.get(idempotencyKey) ?? 0) + 1;
      smsSends.set(idempotencyKey, count);
      // Deterministically drop ~2% (5/256 ≈ 1.95%)
      const byte = crypto.createHash('sha256').update(idempotencyKey).digest()[0] ?? 0;
      if (byte < 5) droppedKeys.add(idempotencyKey);
      return { ok: true, providerMessageId: `sms_${idempotencyKey.slice(-6)}` };
    },
    async pollSmsStatus(key) {
      return droppedKeys.has(key) ? 'UNKNOWN_SILENT_DROP' : 'DELIVERED';
    },
    async sendWhatsApp({ idempotencyKey }) {
      waSends.set(idempotencyKey, (waSends.get(idempotencyKey) ?? 0) + 1);
      return { ok: true, providerMessageId: `wa_${idempotencyKey.slice(-6)}` };
    },
    async sendDepartmentWebhook() {
      return { ok: true, status: 200 };
    },
  };

  const engine = new NotificationEngine(pool, mockProvider, clock);

  beforeAll(async () => {
    await truncateAsMigrator(`
      TRUNCATE TABLE
        notification.notification_deliveries,
        notification.department_webhook_deliveries,
        notification.outbox_events,
        notification.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('delivers 100% of candidates via SMS or WhatsApp fallback with zero duplicate SMS sends', async () => {
    const total = 250;
    const candidateIds = Array.from({ length: total }, () => crypto.randomUUID());

    await engine.enqueueCandidateSmsBatch(1, candidateIds);
    // Duplicate enqueue must be a safe no-op
    const dup = await engine.enqueueCandidateSmsBatch(1, candidateIds.slice(0, 20));
    expect(dup.enqueued).toBe(0);

    await engine.dispatchPendingSms(total);
    // Re-running dispatchPendingSms MUST NEVER resend any accepted SMS!
    const replay = await engine.dispatchPendingSms(total);
    expect(replay.accepted).toBe(0);

    const dlr = await engine.reconcilePendingDlrs(true);
    expect(dlr.fellBackToWhatsApp).toBe(droppedKeys.size);
    expect(droppedKeys.size).toBeGreaterThan(0);

    await engine.dispatchPendingWhatsApp(total);

    // Core Invariant 1: Every SMS idempotencyKey was sent EXACTLY ONCE
    for (const [, count] of smsSends) {
      expect(count).toBe(1);
    }
    expect(smsSends.size).toBe(total);

    // Core Invariant 2: Every candidate received a DELIVERED message on AT LEAST one channel
    const coveredRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(DISTINCT candidate_id)::text AS cnt
       FROM notification.notification_deliveries
       WHERE state = 'DELIVERED'`,
    );
    expect(Number(coveredRes.rows[0]?.cnt)).toBe(total);
  });
});
