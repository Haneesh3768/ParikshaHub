import crypto from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import { z } from 'zod';
import { createTracingMiddleware, type Logger } from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';

export interface FailureConfig {
  outage: boolean;
  simulateOrderTimeout: boolean;
  orderTimeoutResponseDelayMs: number;
  forceOutcome: 'SUCCEEDED' | 'FAILED';
  callbackDelayMs: number;
  duplicateCallbackCount: number;
  delayedCallbackMs: number;
  sendDistinctTxDuplicate: boolean;
  sendLateReversedFailure: boolean;
}

export const DEFAULT_FAILURE_CONFIG: FailureConfig = {
  outage: false,
  simulateOrderTimeout: false,
  orderTimeoutResponseDelayMs: 50,
  forceOutcome: 'SUCCEEDED',
  callbackDelayMs: 30,
  duplicateCallbackCount: 1,
  delayedCallbackMs: 0,
  sendDistinctTxDuplicate: false,
  sendLateReversedFailure: false,
};

const FailureUpdateSchema = z.object({
  outage: z.boolean().optional(),
  simulateOrderTimeout: z.boolean().optional(),
  orderTimeoutResponseDelayMs: z.number().int().min(0).max(30_000).optional(),
  forceOutcome: z.enum(['SUCCEEDED', 'FAILED']).optional(),
  callbackDelayMs: z.number().int().min(0).max(30_000).optional(),
  duplicateCallbackCount: z.number().int().min(0).max(10).optional(),
  delayedCallbackMs: z.number().int().min(0).max(60_000).optional(),
  sendDistinctTxDuplicate: z.boolean().optional(),
  sendLateReversedFailure: z.boolean().optional(),
});

const CreateOrderSchema = z.object({
  merchantOrderId: z.string().uuid(),
  idempotencyKey: z.string().min(1),
  amountPaise: z.number().int().min(1),
  currency: z.string().default('INR'),
  callbackUrl: z.string().url().optional(),
});

const RefundRequestSchema = z.object({
  gatewayOrderId: z.string().min(1),
  refundIdempotencyKey: z.string().min(1),
  amountPaise: z.number().int().min(1),
});

export interface SimOrder {
  gatewayOrderId: string;
  merchantOrderId: string;
  idempotencyKey: string;
  amountPaise: number;
  currency: string;
  status: 'SUCCEEDED' | 'FAILED';
  primaryTxId: string;
  callbackUrl: string;
  createdAt: string;
  callbacksDispatched: Array<{
    gatewayTxId: string;
    outcome: 'SUCCEEDED' | 'FAILED';
    sentAt: string;
    httpStatus: number | null;
    error?: string;
  }>;
}

export interface SimRefund {
  gatewayRefundId: string;
  gatewayOrderId: string;
  refundIdempotencyKey: string;
  amountPaise: number;
  status: 'SUCCEEDED';
  createdAt: string;
}

export interface PaymentGatewaySimDeps {
  webhookSecret: string;
  defaultCallbackUrl: string;
  clock: Clock;
  logger: Logger;
  nodeEnv?: 'development' | 'test' | 'production';
  /** Optional hook so in-process tests can intercept callbacks without external HTTP port */
  customWebhookDispatcher?: (
    url: string,
    body: string,
    signature: string,
  ) => Promise<{ status: number }>;
}

export function signGatewayPayload(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export function createPaymentGatewaySimApp(deps: PaymentGatewaySimDeps): {
  app: Express;
  getFailures: () => FailureConfig;
  setFailures: (patch: Partial<FailureConfig>) => FailureConfig;
  resetAll: () => void;
  getOrders: () => SimOrder[];
} {
  if (deps.nodeEnv === 'production') {
    throw new Error('The payment-gateway simulator cannot run in production.');
  }
  const defaultCallbackOrigin = new URL(deps.defaultCallbackUrl).origin;
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));
  app.use(createTracingMiddleware('payment-gateway-sim', deps.logger));

  let failureConfig: FailureConfig = { ...DEFAULT_FAILURE_CONFIG };
  const ordersByMerchantId = new Map<string, SimOrder>();
  const ordersByGatewayId = new Map<string, SimOrder>();
  const refundsByIdemKey = new Map<string, SimRefund>();
  const pendingTimers = new Set<NodeJS.Timeout>();

  const dispatchCallback = async (
    order: SimOrder,
    gatewayTxId: string,
    outcome: 'SUCCEEDED' | 'FAILED',
  ): Promise<void> => {
    const payload = {
      gatewayOrderId: order.gatewayOrderId,
      merchantOrderId: order.merchantOrderId,
      gatewayTxId,
      amountPaise: order.amountPaise,
      currency: order.currency,
      outcome,
      occurredAt: deps.clock.now().toISOString(),
    };
    const rawBody = JSON.stringify(payload);
    const signature = signGatewayPayload(rawBody, deps.webhookSecret);

    try {
      let status: number;
      if (deps.customWebhookDispatcher) {
        const result = await deps.customWebhookDispatcher(order.callbackUrl, rawBody, signature);
        status = result.status;
      } else {
        const res = await fetch(order.callbackUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-gateway-signature': signature,
          },
          body: rawBody,
        });
        status = res.status;
      }
      order.callbacksDispatched.push({
        gatewayTxId,
        outcome,
        sentAt: deps.clock.now().toISOString(),
        httpStatus: status,
      });
    } catch (err) {
      order.callbacksDispatched.push({
        gatewayTxId,
        outcome,
        sentAt: deps.clock.now().toISOString(),
        httpStatus: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const scheduleTimer = (delayMs: number, fn: () => Promise<void>): void => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      void fn();
    }, delayMs);
    pendingTimers.add(timer);
  };

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'payment-gateway-sim' });
  });

  app.get('/admin/failures', (_req, res) => {
    res.status(200).json(failureConfig);
  });

  app.put('/admin/failures', (req, res) => {
    const parsed = FailureUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    failureConfig = { ...failureConfig, ...parsed.data };
    res.status(200).json(failureConfig);
  });

  app.post('/admin/failures/reset', (_req, res) => {
    failureConfig = { ...DEFAULT_FAILURE_CONFIG };
    res.status(200).json(failureConfig);
  });

  app.get('/admin/orders', (_req, res) => {
    res.status(200).json({
      orders: Array.from(ordersByMerchantId.values()),
      refunds: Array.from(refundsByIdemKey.values()),
    });
  });

  app.post('/gateway/orders', async (req, res) => {
    if (failureConfig.outage) {
      res.status(503).json({ error: 'GATEWAY_OUTAGE', message: 'Simulated vendor 503 outage.' });
      return;
    }

    const parsed = CreateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_ORDER', details: parsed.error.flatten() });
      return;
    }

    const data = parsed.data;
    const callbackUrl = data.callbackUrl ?? deps.defaultCallbackUrl;
    if (new URL(callbackUrl).origin !== defaultCallbackOrigin) {
      res.status(400).json({ error: 'INVALID_CALLBACK_URL' });
      return;
    }
    let order = ordersByMerchantId.get(data.merchantOrderId);
    const isNew = !order;

    if (!order) {
      const gatewayOrderId = `gw_ord_${crypto.randomUUID().slice(0, 12)}`;
      const primaryTxId = `gw_tx_${crypto.randomUUID().slice(0, 12)}`;
      order = {
        gatewayOrderId,
        merchantOrderId: data.merchantOrderId,
        idempotencyKey: data.idempotencyKey,
        amountPaise: data.amountPaise,
        currency: data.currency,
        status: failureConfig.forceOutcome,
        primaryTxId,
        callbackUrl,
        createdAt: deps.clock.now().toISOString(),
        callbacksDispatched: [],
      };
      ordersByMerchantId.set(data.merchantOrderId, order);
      ordersByGatewayId.set(gatewayOrderId, order);
    }

    if (isNew) {
      const capturedOrder = order;
      const snapshotCfg = { ...failureConfig };

      for (let i = 0; i < snapshotCfg.duplicateCallbackCount; i += 1) {
        scheduleTimer(snapshotCfg.callbackDelayMs + i * 15, () =>
          dispatchCallback(capturedOrder, capturedOrder.primaryTxId, capturedOrder.status),
        );
      }

      if (snapshotCfg.sendDistinctTxDuplicate) {
        scheduleTimer(snapshotCfg.callbackDelayMs + 40, () =>
          dispatchCallback(
            capturedOrder,
            `gw_tx_dupe_${crypto.randomUUID().slice(0, 8)}`,
            capturedOrder.status,
          ),
        );
      }

      if (snapshotCfg.delayedCallbackMs > 0) {
        scheduleTimer(snapshotCfg.delayedCallbackMs, () =>
          dispatchCallback(capturedOrder, capturedOrder.primaryTxId, capturedOrder.status),
        );
      }

      if (snapshotCfg.sendLateReversedFailure && capturedOrder.status === 'SUCCEEDED') {
        scheduleTimer(
          Math.max(snapshotCfg.delayedCallbackMs, snapshotCfg.callbackDelayMs) + 80,
          () =>
            dispatchCallback(
              capturedOrder,
              `gw_tx_late_fail_${crypto.randomUUID().slice(0, 8)}`,
              'FAILED',
            ),
        );
      }
    }

    if (failureConfig.simulateOrderTimeout) {
      await new Promise((r) => setTimeout(r, failureConfig.orderTimeoutResponseDelayMs));
      res.status(504).json({
        error: 'GATEWAY_TIMEOUT',
        message: 'Simulated gateway timeout after internal order creation.',
      });
      return;
    }

    res.status(201).json({
      gatewayOrderId: order.gatewayOrderId,
      merchantOrderId: order.merchantOrderId,
      status: 'CREATED',
      createdAt: order.createdAt,
    });
  });

  app.get('/gateway/orders/:merchantOrderId', (req, res) => {
    if (failureConfig.outage) {
      res.status(503).json({ error: 'GATEWAY_OUTAGE' });
      return;
    }
    const order = ordersByMerchantId.get(req.params.merchantOrderId);
    if (!order) {
      res.status(404).json({ error: 'ORDER_NOT_FOUND' });
      return;
    }
    res.status(200).json({
      gatewayOrderId: order.gatewayOrderId,
      merchantOrderId: order.merchantOrderId,
      gatewayTxId: order.primaryTxId,
      amountPaise: order.amountPaise,
      currency: order.currency,
      status: order.status,
    });
  });

  app.post('/gateway/refunds', (req, res) => {
    if (failureConfig.outage) {
      res.status(503).json({ error: 'GATEWAY_OUTAGE' });
      return;
    }
    const parsed = RefundRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_REFUND', details: parsed.error.flatten() });
      return;
    }
    const existing = refundsByIdemKey.get(parsed.data.refundIdempotencyKey);
    if (existing) {
      res.status(200).json(existing);
      return;
    }

    const order = ordersByGatewayId.get(parsed.data.gatewayOrderId);
    if (!order) {
      res.status(404).json({ error: 'ORDER_NOT_FOUND' });
      return;
    }

    const refund: SimRefund = {
      gatewayRefundId: `gw_ref_${crypto.randomUUID().slice(0, 12)}`,
      gatewayOrderId: parsed.data.gatewayOrderId,
      refundIdempotencyKey: parsed.data.refundIdempotencyKey,
      amountPaise: parsed.data.amountPaise,
      status: 'SUCCEEDED',
      createdAt: deps.clock.now().toISOString(),
    };
    refundsByIdemKey.set(parsed.data.refundIdempotencyKey, refund);
    res.status(201).json(refund);
  });

  return {
    app,
    getFailures: () => ({ ...failureConfig }),
    setFailures: (patch) => {
      failureConfig = { ...failureConfig, ...patch };
      return { ...failureConfig };
    },
    resetAll: () => {
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
      failureConfig = { ...DEFAULT_FAILURE_CONFIG };
      ordersByMerchantId.clear();
      ordersByGatewayId.clear();
      refundsByIdemKey.clear();
    },
    getOrders: () => Array.from(ordersByMerchantId.values()),
  };
}
