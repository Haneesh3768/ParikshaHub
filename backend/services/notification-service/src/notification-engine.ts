import crypto from 'node:crypto';
import { canResendSameChannel, type NotificationDeliveryState } from '@pariksha/contracts';
import { withTransaction, type Pool } from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';

export interface NotificationProviderPort {
  sendSms(input: {
    idempotencyKey: string;
    recipient: string;
    body: string;
  }): Promise<
    | { ok: true; providerMessageId: string }
    | { ok: false; status: number; ambiguous: boolean; error: string }
  >;
  pollSmsStatus(idempotencyKey: string): Promise<'DELIVERED' | 'UNKNOWN_SILENT_DROP' | 'FAILED'>;
  sendWhatsApp(input: {
    idempotencyKey: string;
    recipient: string;
    body: string;
  }): Promise<{ ok: true; providerMessageId: string } | { ok: false; error: string }>;
  sendDepartmentWebhook(
    departmentCode: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; error?: string }>;
}

export class HttpNotificationProviderAdapter implements NotificationProviderPort {
  constructor(private readonly baseUrl: string) {}

  async sendSms(input: { idempotencyKey: string; recipient: string; body: string }) {
    try {
      const res = await fetch(`${this.baseUrl}/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 202 || res.status === 200) {
        const json = (await res.json()) as { providerMessageId: string };
        return { ok: true as const, providerMessageId: json.providerMessageId };
      }
      return {
        ok: false as const,
        status: res.status,
        ambiguous: res.status >= 502 && res.status <= 504,
        error: `HTTP_${res.status}`,
      };
    } catch (err) {
      return {
        ok: false as const,
        status: 0,
        ambiguous: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async pollSmsStatus(
    idempotencyKey: string,
  ): Promise<'DELIVERED' | 'UNKNOWN_SILENT_DROP' | 'FAILED'> {
    try {
      const res = await fetch(
        `${this.baseUrl}/sms/status?idempotencyKey=${encodeURIComponent(idempotencyKey)}`,
        { signal: AbortSignal.timeout(3000) },
      );
      if (res.status === 404) return 'FAILED';
      if (!res.ok) return 'UNKNOWN_SILENT_DROP';
      const json = (await res.json()) as { dlrStatus?: string };
      if (json.dlrStatus === 'DELIVERED') return 'DELIVERED';
      if (json.dlrStatus === 'FAILED') return 'FAILED';
      return 'UNKNOWN_SILENT_DROP';
    } catch {
      return 'UNKNOWN_SILENT_DROP';
    }
  }

  async sendWhatsApp(input: { idempotencyKey: string; recipient: string; body: string }) {
    try {
      const res = await fetch(`${this.baseUrl}/whatsapp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { ok: false as const, error: `HTTP_${res.status}` };
      const json = (await res.json()) as { providerMessageId: string };
      return { ok: true as const, providerMessageId: json.providerMessageId };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async sendDepartmentWebhook(departmentCode: string, payload: Record<string, unknown>) {
    try {
      const res = await fetch(
        `${this.baseUrl}/departments/${encodeURIComponent(departmentCode)}/webhook`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(3000),
        },
      );
      if (res.ok) return { ok: true, status: res.status };
      return { ok: false, status: res.status, error: `HTTP_${res.status}` };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class NotificationEngine {
  constructor(
    private readonly pool: Pool,
    private readonly provider: NotificationProviderPort,
    private readonly clock: Clock,
  ) {}

  async enqueueCandidateSmsBatch(
    revisionNumber: number,
    candidateIds: string[],
    messageTemplate?: string,
  ): Promise<{ enqueued: number }> {
    const chunkSize = 1_000;
    let enqueued = 0;
    const nowIso = this.clock.now().toISOString();

    for (let offset = 0; offset < candidateIds.length; offset += chunkSize) {
      const slice = candidateIds.slice(offset, offset + chunkSize);
      const ids = slice.map(() => crypto.randomUUID());
      const ikeys = slice.map((cid) => `notif:${cid}:r${revisionNumber}:SMS`);
      const bodies = slice.map(
        () => messageTemplate ?? `ParikshaHub Result Revision v${revisionNumber} is now published.`,
      );
      const res = await this.pool.query(
        `INSERT INTO notification.notification_deliveries (
          id, candidate_id, revision_number, channel, idempotency_key, state, message_body, created_at, updated_at
         )
         SELECT t.id, t.cid, $4, 'SMS', t.ikey, 'PENDING', t.body, $5::timestamptz, $5::timestamptz
         FROM UNNEST($1::uuid[], $2::uuid[], $3::text[], $6::text[])
           AS t(id, cid, ikey, body)
         ON CONFLICT (candidate_id, revision_number, channel) DO NOTHING`,
        [ids, slice, ikeys, revisionNumber, nowIso, bodies],
      );
      enqueued += res.rowCount ?? 0;
    }

    return { enqueued };
  }

  /**
   * Dispatches PENDING SMS deliveries strictly respecting single-dispatch lock (Correction #3).
   */
  async dispatchPendingSms(limit: number = 100): Promise<{
    accepted: number;
    ambiguous: number;
    rejected: number;
    rateLimited: number;
  }> {
    const pendingRes = await this.pool.query<{
      id: string;
      candidate_id: string;
      revision_number: number;
      idempotency_key: string;
      state: NotificationDeliveryState;
      message_body: string;
    }>(
      `SELECT id, candidate_id, revision_number, idempotency_key, state, message_body
       FROM notification.notification_deliveries
       WHERE channel = 'SMS' AND state = 'PENDING'
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit],
    );

    let accepted = 0;
    let ambiguous = 0;
    let rejected = 0;
    let rateLimited = 0;

    for (const row of pendingRes.rows) {
      if (!canResendSameChannel(row.state)) continue;

      const claim = await this.pool.query(
        `UPDATE notification.notification_deliveries
         SET state = 'DISPATCHING', attempt_count = attempt_count + 1, updated_at = $2::timestamptz
         WHERE id = $1::uuid AND state = 'PENDING'`,
        [row.id, this.clock.now().toISOString()],
      );
      if (claim.rowCount === 0) continue;

      const res = await this.provider.sendSms({
        idempotencyKey: row.idempotency_key,
        recipient: row.candidate_id,
        body: row.message_body,
      });

      const now = this.clock.now();
      if (res.ok) {
        const dlrDeadline = new Date(now.getTime() + 60_000).toISOString();
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'ACCEPTED_AWAITING_DLR',
               provider_id = 'sms-primary',
               provider_message_id = $2,
               dlr_deadline_at = $3::timestamptz,
               updated_at = $4::timestamptz
           WHERE id = $1::uuid`,
          [row.id, res.providerMessageId, dlrDeadline, now.toISOString()],
        );
        accepted += 1;
      } else if (res.status === 429) {
        // Explicit rate limit backpressure (safe to return to PENDING because provider rejected pre-accept)
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'PENDING', last_error = 'RATE_LIMIT_429', updated_at = $2::timestamptz
           WHERE id = $1::uuid`,
          [row.id, now.toISOString()],
        );
        rateLimited += 1;
      } else if (res.ambiguous) {
        // NEVER re-dispatch SMS! Move to DISPATCH_AMBIGUOUS for status polling only.
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'DISPATCH_AMBIGUOUS',
               dlr_deadline_at = $2::timestamptz,
               last_error = $3,
               updated_at = $4::timestamptz
           WHERE id = $1::uuid`,
          [row.id, new Date(now.getTime() + 60_000).toISOString(), res.error, now.toISOString()],
        );
        ambiguous += 1;
      } else {
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'PROVIDER_REJECTED', last_error = $2, updated_at = $3::timestamptz
           WHERE id = $1::uuid`,
          [row.id, res.error, now.toISOString()],
        );
        await this.enqueueWhatsAppFallback(row.candidate_id, row.revision_number, row.message_body);
        rejected += 1;
      }
    }

    return { accepted, ambiguous, rejected, rateLimited };
  }

  /**
   * Reconciles SMS awaiting DLR past deadline: polls provider status ONLY,
   * never resends SMS; falls back to WHATSAPP if DLR is missing/unconfirmed!
   */
  async reconcilePendingDlrs(forceAll: boolean = false): Promise<{
    delivered: number;
    fellBackToWhatsApp: number;
  }> {
    const nowIso = this.clock.now().toISOString();
    const res = await this.pool.query<{
      id: string;
      candidate_id: string;
      revision_number: number;
      idempotency_key: string;
      message_body: string;
    }>(
      forceAll
        ? `SELECT id, candidate_id, revision_number, idempotency_key, message_body
           FROM notification.notification_deliveries
           WHERE channel = 'SMS' AND state IN ('ACCEPTED_AWAITING_DLR', 'DISPATCH_AMBIGUOUS')`
        : `SELECT id, candidate_id, revision_number, idempotency_key, message_body
           FROM notification.notification_deliveries
           WHERE channel = 'SMS' AND state IN ('ACCEPTED_AWAITING_DLR', 'DISPATCH_AMBIGUOUS')
             AND dlr_deadline_at <= $1::timestamptz`,
      forceAll ? [] : [nowIso],
    );

    let delivered = 0;
    let fellBackToWhatsApp = 0;

    for (const row of res.rows) {
      const status = await this.provider.pollSmsStatus(row.idempotency_key);
      if (status === 'DELIVERED') {
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'DELIVERED', delivered_at = $2::timestamptz, updated_at = $2::timestamptz
           WHERE id = $1::uuid`,
          [row.id, nowIso],
        );
        delivered += 1;
      } else {
        await withTransaction(this.pool, async (client) => {
          await client.query(
            `UPDATE notification.notification_deliveries
             SET state = 'FALLBACK_TRIGGERED',
                 last_error = 'DLR_MISSING_UNCONFIRMED',
                 updated_at = $2::timestamptz
             WHERE id = $1::uuid`,
            [row.id, nowIso],
          );
          await client.query(
            `INSERT INTO notification.notification_deliveries (
              id, candidate_id, revision_number, channel, idempotency_key, state, message_body, created_at, updated_at
             ) VALUES ($1::uuid, $2::uuid, $3, 'WHATSAPP', $4, 'PENDING', $5, $6::timestamptz, $6::timestamptz)
             ON CONFLICT (candidate_id, revision_number, channel) DO NOTHING`,
            [
              crypto.randomUUID(),
              row.candidate_id,
              row.revision_number,
              `notif:${row.candidate_id}:r${row.revision_number}:WHATSAPP`,
              row.message_body,
              nowIso,
            ],
          );
        });
        fellBackToWhatsApp += 1;
      }
    }

    return { delivered, fellBackToWhatsApp };
  }

  async dispatchPendingWhatsApp(
    limit: number = 100,
    maxAttempts: number = 5,
  ): Promise<{ delivered: number; failed: number }> {
    const nowIso = this.clock.now().toISOString();
    const res = await this.pool.query<{
      id: string;
      candidate_id: string;
      idempotency_key: string;
      message_body: string;
      attempt_count: number;
    }>(
      `WITH claimed AS (
         SELECT id
         FROM notification.notification_deliveries
         WHERE channel = 'WHATSAPP' AND state = 'PENDING' AND attempt_count < $2
         ORDER BY created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE notification.notification_deliveries d
       SET state = 'DISPATCHING', attempt_count = d.attempt_count + 1, updated_at = $3::timestamptz
       FROM claimed c
       WHERE d.id = c.id
       RETURNING d.id, d.candidate_id, d.idempotency_key, d.message_body, d.attempt_count`,
      [limit, maxAttempts, nowIso],
    );

    let delivered = 0;
    let failed = 0;

    for (const row of res.rows) {
      const sendRes = await this.provider.sendWhatsApp({
        idempotencyKey: row.idempotency_key,
        recipient: row.candidate_id,
        body: row.message_body,
      });
      if (sendRes.ok) {
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = 'DELIVERED', provider_id = 'whatsapp-fallback', provider_message_id = $2,
               delivered_at = $3::timestamptz, updated_at = $3::timestamptz, last_error = NULL
           WHERE id = $1::uuid`,
          [row.id, sendRes.providerMessageId, nowIso],
        );
        delivered += 1;
      } else {
        const nextState = row.attempt_count >= maxAttempts ? 'FAILED_TERMINAL' : 'PENDING';
        await this.pool.query(
          `UPDATE notification.notification_deliveries
           SET state = $2, last_error = $3, updated_at = $4::timestamptz
           WHERE id = $1::uuid`,
          [row.id, nextState, sendRes.error, nowIso],
        );
        failed += 1;
      }
    }

    return { delivered, failed };
  }

  // --- Isolated 40-Department Revision Webhooks (Scenario 14) ---

  async enqueueDepartmentWebhooks(
    revisionNumber: number,
    departmentCodes: string[],
    payload: Record<string, unknown>,
  ): Promise<{ enqueued: number }> {
    const nowIso = this.clock.now().toISOString();
    let enqueued = 0;
    for (const dept of departmentCodes) {
      const res = await this.pool.query(
        `INSERT INTO notification.department_webhook_deliveries (
          id, revision_number, department_code, idempotency_key, status, payload_json, next_attempt_at, created_at, updated_at
         ) VALUES ($1::uuid, $2, $3, $4, 'PENDING', $5::jsonb, $6::timestamptz, $6::timestamptz, $6::timestamptz)
         ON CONFLICT (revision_number, department_code) DO NOTHING`,
        [
          crypto.randomUUID(),
          revisionNumber,
          dept,
          `dept:${dept}:rev:${revisionNumber}`,
          JSON.stringify({ ...payload, revisionNumber, departmentCode: dept }),
          nowIso,
        ],
      );
      enqueued += res.rowCount ?? 0;
    }
    return { enqueued };
  }

  async dispatchPendingDepartmentWebhooks(
    ignoreBackoff: boolean = false,
    maxAttempts: number = 8,
  ): Promise<{
    delivered: number;
    retryPending: number;
  }> {
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const res = await this.pool.query<{
      id: string;
      department_code: string;
      attempt_count: number;
      payload_json: Record<string, unknown>;
    }>(
      ignoreBackoff
        ? `WITH claimed AS (
             SELECT id FROM notification.department_webhook_deliveries
             WHERE status IN ('PENDING', 'RETRY_PENDING') AND attempt_count < $1
             ORDER BY department_code ASC
             LIMIT 100
             FOR UPDATE SKIP LOCKED
           )
           UPDATE notification.department_webhook_deliveries w
           SET status = 'IN_FLIGHT', attempt_count = w.attempt_count + 1, updated_at = $2::timestamptz
           FROM claimed c
           WHERE w.id = c.id
           RETURNING w.id, w.department_code, w.attempt_count, w.payload_json`
        : `WITH claimed AS (
             SELECT id FROM notification.department_webhook_deliveries
             WHERE status IN ('PENDING', 'RETRY_PENDING')
               AND next_attempt_at <= $1::timestamptz
               AND attempt_count < $2
             ORDER BY department_code ASC
             LIMIT 100
             FOR UPDATE SKIP LOCKED
           )
           UPDATE notification.department_webhook_deliveries w
           SET status = 'IN_FLIGHT', attempt_count = w.attempt_count + 1, updated_at = $1::timestamptz
           FROM claimed c
           WHERE w.id = c.id
           RETURNING w.id, w.department_code, w.attempt_count, w.payload_json`,
      ignoreBackoff ? [maxAttempts, nowIso] : [nowIso, maxAttempts],
    );

    let delivered = 0;
    let retryPending = 0;

    for (const row of res.rows) {
      const out = await this.provider.sendDepartmentWebhook(row.department_code, row.payload_json);
      if (out.ok) {
        await this.pool.query(
          `UPDATE notification.department_webhook_deliveries
           SET status = 'DELIVERED', last_http_status = $2, delivered_at = $3::timestamptz,
               updated_at = $3::timestamptz, last_error = NULL
           WHERE id = $1::uuid`,
          [row.id, out.status, nowIso],
        );
        delivered += 1;
      } else {
        const nextStatus = row.attempt_count >= maxAttempts ? 'FAILED_DLQ' : 'RETRY_PENDING';
        const backoffMs = Math.min(300_000, 10_000 * 2 ** Math.min(row.attempt_count, 5));
        const nextAt = new Date(now.getTime() + backoffMs).toISOString();
        await this.pool.query(
          `UPDATE notification.department_webhook_deliveries
           SET status = $2, last_http_status = $3, last_error = $4,
               next_attempt_at = $5::timestamptz, updated_at = $6::timestamptz
           WHERE id = $1::uuid`,
          [row.id, nextStatus, out.status, out.error ?? 'UNAVAILABLE', nextAt, nowIso],
        );
        retryPending += 1;
      }
    }

    return { delivered, retryPending };
  }

  private async enqueueWhatsAppFallback(
    candidateId: string,
    revisionNumber: number,
    messageBody: string,
  ): Promise<void> {
    const nowIso = this.clock.now().toISOString();
    await this.pool.query(
      `INSERT INTO notification.notification_deliveries (
        id, candidate_id, revision_number, channel, idempotency_key, state, message_body, created_at, updated_at
       ) VALUES ($1::uuid, $2::uuid, $3, 'WHATSAPP', $4, 'PENDING', $5, $6::timestamptz, $6::timestamptz)
       ON CONFLICT (candidate_id, revision_number, channel) DO NOTHING`,
      [
        crypto.randomUUID(),
        candidateId,
        revisionNumber,
        `notif:${candidateId}:r${revisionNumber}:WHATSAPP`,
        messageBody,
        nowIso,
      ],
    );
  }
}
