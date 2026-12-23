import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { calculateApplicationFee } from '@pariksha/contracts';
import { createLogger } from '@pariksha/observability';
import { InjectableClock } from '@pariksha/shared-config';
import {
  hashPassword,
  verifyPassword,
} from '../../../backend/services/candidate-exam-service/src/modules/application/password.js';
import { verifyGatewaySignature } from '../../../backend/services/payment-service/src/payment-processor.js';
import {
  createPaymentGatewaySimApp,
  signGatewayPayload,
} from '../../../backend/simulators/payment-gateway/src/app.js';

describe('Application & Payment Unit — Application Fee, Password Scrypt, HMAC & Simulator', () => {
  it('calculates deterministic server-side examination fees and PwD waivers', () => {
    expect(calculateApplicationFee({ category: 'GEN', isPwd: false })).toEqual({
      amountPaise: 50_000,
      feeCategory: 'GEN_STANDARD',
      feeWaiverApplied: false,
    });
    expect(calculateApplicationFee({ category: 'OBC', isPwd: false }).amountPaise).toBe(50_000);
    expect(calculateApplicationFee({ category: 'EWS', isPwd: false }).amountPaise).toBe(50_000);
    expect(calculateApplicationFee({ category: 'SC', isPwd: false })).toEqual({
      amountPaise: 25_000,
      feeCategory: 'SC_CONCESSIONAL',
      feeWaiverApplied: false,
    });
    expect(calculateApplicationFee({ category: 'ST', isPwd: false }).amountPaise).toBe(25_000);
    expect(calculateApplicationFee({ category: 'GEN', isPwd: true })).toEqual({
      amountPaise: 0,
      feeCategory: 'PWD_WAIVER',
      feeWaiverApplied: true,
    });
  });

  it('hashes and verifies candidate passwords with constant-time scrypt', async () => {
    const hash1 = await hashPassword('SuperSecretPass123!');
    const hash2 = await hashPassword('SuperSecretPass123!');

    // Random 16-byte salt guarantees distinct hashes
    expect(hash1).not.toBe(hash2);
    expect(await verifyPassword('SuperSecretPass123!', hash1)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash1)).toBe(false);
    expect(await verifyPassword('SuperSecretPass123!', 'malformed-hash')).toBe(false);
  });

  it('verifies HMAC-SHA256 webhook signatures strictly against raw payload bytes', () => {
    const secret = 'test_webhook_secret';
    const raw = Buffer.from(
      JSON.stringify({ merchantOrderId: '123', outcome: 'SUCCEEDED' }),
      'utf8',
    );
    const sig = signGatewayPayload(raw.toString('utf8'), secret);

    expect(verifyGatewaySignature(raw, sig, secret)).toBe(true);
    expect(verifyGatewaySignature(Buffer.from('{"tampered":true}'), sig, secret)).toBe(false);
    expect(verifyGatewaySignature(raw, 'bad-signature', secret)).toBe(false);
    expect(verifyGatewaySignature(raw, '', secret)).toBe(false);
  });

  it('supports runtime failure injection and idempotent refunds in payment-gateway simulator', async () => {
    const clock = new InjectableClock('2026-12-22T14:00:00.000Z');
    const sim = createPaymentGatewaySimApp({
      webhookSecret: 'secret',
      defaultCallbackUrl: 'http://localhost:9999/unused',
      clock,
      logger: createLogger('sim-unit-test', 'silent'),
      customWebhookDispatcher: async () => ({ status: 200 }),
    });

    // Enable outage mode
    await request(sim.app).put('/admin/failures').send({ outage: true }).expect(200);
    await request(sim.app)
      .post('/gateway/orders')
      .send({
        merchantOrderId: crypto.randomUUID(),
        idempotencyKey: 'k1',
        amountPaise: 50000,
      })
      .expect(503);

    // Reset and create order + idempotent refund
    await request(sim.app).post('/admin/failures/reset').expect(200);
    const merchantOrderId = crypto.randomUUID();
    const orderRes = await request(sim.app)
      .post('/gateway/orders')
      .send({
        merchantOrderId,
        idempotencyKey: 'k2',
        amountPaise: 50000,
      })
      .expect(201);

    const ref1 = await request(sim.app)
      .post('/gateway/refunds')
      .send({
        gatewayOrderId: orderRes.body.gatewayOrderId,
        refundIdempotencyKey: 'refund:obj:1',
        amountPaise: 5000,
      })
      .expect(201);

    const ref2 = await request(sim.app)
      .post('/gateway/refunds')
      .send({
        gatewayOrderId: orderRes.body.gatewayOrderId,
        refundIdempotencyKey: 'refund:obj:1',
        amountPaise: 5000,
      })
      .expect(200);

    expect(ref1.body.gatewayRefundId).toBe(ref2.body.gatewayRefundId);
    sim.resetAll();
  });
});
