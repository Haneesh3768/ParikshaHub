import crypto from 'node:crypto';
import express, { type Express } from 'express';
import { planNotificationCapacity } from '@pariksha/contracts';
import type { Pool } from '@pariksha/database';
import {
  createRequireAuth,
  createTracingMiddleware,
  requireRoles,
  type Logger,
  type ServiceMetrics,
  type TokenVerifier,
} from '@pariksha/observability';
import type { Clock, BaseEnv } from '@pariksha/shared-config';
import type { NotificationEngine } from './notification-engine.js';

export interface NotificationAppDeps {
  pool: Pool;
  engine: NotificationEngine;
  clock: Clock;
  logger: Logger;
  metrics: ServiceMetrics;
  tokenVerifier: TokenVerifier;
  nodeEnv: BaseEnv['NODE_ENV'];
  checkHealth?: () => Promise<{ ok: boolean; details?: unknown }>;
}

export function createNotificationApp(deps: NotificationAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(createTracingMiddleware('notification-service', deps.logger, deps.metrics));
  const requireAuth = createRequireAuth(deps.tokenVerifier);

  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'notification-service',
      timestamp: deps.clock.now().toISOString(),
    });
  });

  app.get('/readyz', async (_req, res) => {
    if (!deps.checkHealth) {
      res.status(200).json({ ready: true });
      return;
    }
    const st = await deps.checkHealth();
    res.status(st.ok ? 200 : 503).json({ ready: st.ok, details: st.details });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', deps.metrics.registry.contentType);
    res.status(200).send(await deps.metrics.registry.metrics());
  });

  app.get(
    '/api/v1/admin/notifications/overview',
    requireAuth,
    requireRoles('SUPER_ADMIN', 'EXAM_ADMIN'),
    async (_req, res) => {
      const [deliveryRes, deptRes] = await Promise.all([
        deps.pool.query<{ channel: string; state: string; cnt: string }>(
          `SELECT channel, state, COUNT(*)::text AS cnt FROM notification.notification_deliveries GROUP BY 1, 2`,
        ),
        deps.pool.query(
          `SELECT revision_number, department_code, status, attempt_count, last_http_status, last_error, delivered_at
         FROM notification.department_webhook_deliveries ORDER BY department_code ASC LIMIT 50`,
        ),
      ]);
      const capacityPlan = planNotificationCapacity({
        totalRecipients: 900_000,
        smsRatePerProviderPerSec: 100,
        smsProviderCount: 5,
        whatsappRatePerSec: 100,
        targetSlaMinutes: 30,
      });
      res.status(200).json({
        deliveryStats: deliveryRes.rows.map((r) => ({ ...r, count: Number(r.cnt) })),
        departmentWebhooks: deptRes.rows,
        capacityPlan,
      });
    },
  );

  app.post(
    '/api/v1/admin/notifications/simulate-burst',
    requireAuth,
    requireRoles('SUPER_ADMIN'),
    async (req, res) => {
      if (deps.nodeEnv === 'production') {
        res.status(404).json({ error: 'NOT_FOUND' });
        return;
      }
      const count = Math.min(
        200,
        Math.max(1, Number((req.body as { count?: number }).count ?? 50)),
      );
      const candidateIds = Array.from({ length: count }, () => crypto.randomUUID());
      await deps.engine.enqueueCandidateSmsBatch(1, candidateIds);
      const sms = await deps.engine.dispatchPendingSms(count);
      const dlr = await deps.engine.reconcilePendingDlrs(true);
      const wa = await deps.engine.dispatchPendingWhatsApp(count);
      res.status(200).json({ count, sms, dlr, wa });
    },
  );

  app.post(
    '/api/v1/admin/notifications/simulate-departments',
    requireAuth,
    requireRoles('SUPER_ADMIN'),
    async (_req, res) => {
      if (deps.nodeEnv === 'production') {
        res.status(404).json({ error: 'NOT_FOUND' });
        return;
      }
      const depts = Array.from({ length: 40 }, (_, i) => `DEPT-${String(i + 1).padStart(2, '0')}`);
      await deps.engine.enqueueDepartmentWebhooks(2, depts, { meritHash: 'demo-rev-2' });
      const out = await deps.engine.dispatchPendingDepartmentWebhooks(true);
      res.status(200).json(out);
    },
  );

  return app;
}
