import crypto from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import { z } from 'zod';
import type { Logger } from '@pariksha/observability';

export interface NotificationSimFaultConfig {
  smsRatePerSec: number;
  smsSilentDropRate: number; // e.g. 0.02 = 2% silent drops (never sends DLR)
  smsOutage: boolean;
  whatsappOutage: boolean;
  downDepartments: string[]; // e.g. ['DEPT-07'] returns 503
}

const FaultSchema = z.object({
  smsRatePerSec: z.number().int().min(1).max(10_000).optional(),
  smsSilentDropRate: z.number().min(0).max(1).optional(),
  smsOutage: z.boolean().optional(),
  whatsappOutage: z.boolean().optional(),
  downDepartments: z.array(z.string()).optional(),
});

export interface SentMessageRecord {
  providerMessageId: string;
  idempotencyKey: string;
  channel: 'SMS' | 'WHATSAPP';
  recipient: string;
  dlrStatus: 'DELIVERED' | 'UNKNOWN_SILENT_DROP';
}

export function createNotificationSimApp(deps: { logger: Logger }): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  let config: NotificationSimFaultConfig = {
    smsRatePerSec: 100,
    smsSilentDropRate: 0.02,
    smsOutage: false,
    whatsappOutage: false,
    downDepartments: [],
  };

  const messagesByKey = new Map<string, SentMessageRecord>();
  const deptReceived = new Map<string, Array<{ revisionNumber: number; receivedAt: string }>>();
  let smsWindowStartMs = Date.now();
  let smsCountInWindow = 0;

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'notification-sim', config });
  });

  app.get('/admin/failures', (_req, res) => {
    res.status(200).json({
      config,
      smsSentCount: Array.from(messagesByKey.values()).filter((m) => m.channel === 'SMS').length,
      whatsappSentCount: Array.from(messagesByKey.values()).filter((m) => m.channel === 'WHATSAPP')
        .length,
      departmentDeliveries: Object.fromEntries(deptReceived.entries()),
    });
  });

  app.put('/admin/failures', (req, res) => {
    const parsed = FaultSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
      return;
    }
    config = { ...config, ...parsed.data };
    deps.logger.info({ config }, 'Updated notification-sim fault configuration');
    res.status(200).json({ config });
  });

  app.post('/admin/reset', (_req, res) => {
    config = {
      smsRatePerSec: 100,
      smsSilentDropRate: 0.02,
      smsOutage: false,
      whatsappOutage: false,
      downDepartments: [],
    };
    messagesByKey.clear();
    deptReceived.clear();
    res.status(200).json({ config });
  });

  // --- SMS Provider (Rate-limited 100/s + deterministic silent drop %) ---
  app.post('/sms/send', (req, res) => {
    if (config.smsOutage) {
      res.status(503).json({ error: 'SMS_PROVIDER_OUTAGE' });
      return;
    }
    const now = Date.now();
    if (now - smsWindowStartMs >= 1000) {
      smsWindowStartMs = now;
      smsCountInWindow = 0;
    }
    if (smsCountInWindow >= config.smsRatePerSec) {
      res.status(429).json({ error: 'RATE_LIMIT_EXCEEDED', limitPerSec: config.smsRatePerSec });
      return;
    }

    const { idempotencyKey, recipient } = req.body as {
      idempotencyKey?: string;
      recipient?: string;
      body?: string;
    };
    if (!idempotencyKey || !recipient) {
      res.status(400).json({ error: 'MISSING_FIELDS' });
      return;
    }

    const existing = messagesByKey.get(idempotencyKey);
    if (existing) {
      res.status(202).json({
        providerMessageId: existing.providerMessageId,
        status: 'ACCEPTED_AWAITING_DLR',
        replayed: true,
      });
      return;
    }

    smsCountInWindow += 1;
    // Deterministic hash-based silent drop rate (exact reproducibility!)
    const hashByte = crypto.createHash('sha256').update(idempotencyKey).digest()[0] ?? 0;
    const dropped = hashByte / 255 < config.smsSilentDropRate;
    const providerMessageId = `sms_${crypto.randomUUID().slice(0, 12)}`;

    const rec: SentMessageRecord = {
      providerMessageId,
      idempotencyKey,
      channel: 'SMS',
      recipient,
      dlrStatus: dropped ? 'UNKNOWN_SILENT_DROP' : 'DELIVERED',
    };
    messagesByKey.set(idempotencyKey, rec);

    res.status(202).json({
      providerMessageId,
      status: 'ACCEPTED_AWAITING_DLR',
    });
  });

  app.get('/sms/status', (req, res) => {
    const key = String(req.query.idempotencyKey ?? '');
    const rec = messagesByKey.get(key);
    if (!rec) {
      res.status(404).json({ status: 'NOT_FOUND' });
      return;
    }
    res.status(200).json({
      providerMessageId: rec.providerMessageId,
      dlrStatus: rec.dlrStatus,
    });
  });

  // --- WhatsApp Fallback Provider ---
  app.post('/whatsapp/send', (req, res) => {
    if (config.whatsappOutage) {
      res.status(503).json({ error: 'WHATSAPP_PROVIDER_OUTAGE' });
      return;
    }
    const { idempotencyKey, recipient } = req.body as {
      idempotencyKey?: string;
      recipient?: string;
    };
    if (!idempotencyKey || !recipient) {
      res.status(400).json({ error: 'MISSING_FIELDS' });
      return;
    }
    const existing = messagesByKey.get(idempotencyKey);
    if (existing) {
      res.status(200).json({
        providerMessageId: existing.providerMessageId,
        dlrStatus: 'DELIVERED',
        replayed: true,
      });
      return;
    }
    const providerMessageId = `wa_${crypto.randomUUID().slice(0, 12)}`;
    messagesByKey.set(idempotencyKey, {
      providerMessageId,
      idempotencyKey,
      channel: 'WHATSAPP',
      recipient,
      dlrStatus: 'DELIVERED',
    });
    res.status(200).json({ providerMessageId, dlrStatus: 'DELIVERED' });
  });

  // --- 40 Recruiting Department Webhook Receivers ---
  app.post('/departments/:deptCode/webhook', (req, res) => {
    const deptCode = req.params.deptCode!;
    if (config.downDepartments.includes(deptCode)) {
      res.status(503).json({ error: 'DEPARTMENT_ENDPOINT_UNAVAILABLE', departmentCode: deptCode });
      return;
    }
    const list = deptReceived.get(deptCode) ?? [];
    list.push({
      revisionNumber: Number((req.body as { revisionNumber?: number }).revisionNumber ?? 1),
      receivedAt: new Date().toISOString(),
    });
    deptReceived.set(deptCode, list);
    res.status(200).json({ accepted: true, departmentCode: deptCode });
  });

  return app;
}
