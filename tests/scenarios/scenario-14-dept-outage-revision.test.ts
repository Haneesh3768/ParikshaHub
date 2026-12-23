import { truncateAsMigrator } from '../helpers/db-admin.js';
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

describe('Scenario 14 — Result Revision Notifies 40 Departments Even When 1 Department Endpoint Is Unavailable', () => {
  const pool = createPgPool(NOTIF_DB_URL, 10);
  const clock = new SystemClock();
  let dept07Down = true;

  const mockProvider: NotificationProviderPort = {
    async sendSms() {
      return { ok: true, providerMessageId: 'sms_noop' };
    },
    async pollSmsStatus() {
      return 'DELIVERED';
    },
    async sendWhatsApp() {
      return { ok: true, providerMessageId: 'wa_noop' };
    },
    async sendDepartmentWebhook(deptCode) {
      if (deptCode === 'DEPT-07' && dept07Down) {
        return { ok: false, status: 503, error: 'HTTP_503' };
      }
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

  it('delivers revision v2 to 39 departments immediately while isolating DEPT-07 for retry until recovery', async () => {
    const depts = Array.from({ length: 40 }, (_, i) => `DEPT-${String(i + 1).padStart(2, '0')}`);
    await engine.enqueueDepartmentWebhooks(2, depts, { meritHash: 'rev2-hash' });

    const first = await engine.dispatchPendingDepartmentWebhooks(true);
    expect(first.delivered).toBe(39);
    expect(first.retryPending).toBe(1);

    const pendingRow = await pool.query<{ department_code: string; status: string }>(
      `SELECT department_code, status FROM notification.department_webhook_deliveries WHERE status <> 'DELIVERED'`,
    );
    expect(pendingRow.rows).toEqual([{ department_code: 'DEPT-07', status: 'RETRY_PENDING' }]);

    // DEPT-07 recovers -> retry delivers remaining 1 cleanly (40/40 total)
    dept07Down = false;
    const second = await engine.dispatchPendingDepartmentWebhooks(true);
    expect(second.delivered).toBe(1);
    expect(second.retryPending).toBe(0);

    const doneRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM notification.department_webhook_deliveries WHERE status = 'DELIVERED'`,
    );
    expect(Number(doneRes.rows[0]?.cnt)).toBe(40);
  });
});
