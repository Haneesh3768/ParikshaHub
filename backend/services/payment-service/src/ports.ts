import { z } from 'zod';

export interface GatewayOrderResult {
  outcome: 'CREATED' | 'TIMEOUT' | 'OUTAGE';
  gatewayOrderId?: string;
  error?: string;
}

export interface GatewayStatusResult {
  found: boolean;
  outage?: boolean;
  gatewayOrderId?: string;
  gatewayTxId?: string;
  status?: 'SUCCEEDED' | 'FAILED';
  amountPaise?: number;
}

export interface GatewayRefundResult {
  outcome: 'SUCCEEDED' | 'OUTAGE' | 'NOT_FOUND';
  gatewayRefundId?: string;
}

export interface PaymentGatewayPort {
  createOrder(input: {
    merchantOrderId: string;
    idempotencyKey: string;
    amountPaise: number;
    currency: string;
    callbackUrl: string;
  }): Promise<GatewayOrderResult>;
  queryOrderStatus(merchantOrderId: string): Promise<GatewayStatusResult>;
  refundOrder(input: {
    gatewayOrderId: string;
    refundIdempotencyKey: string;
    amountPaise: number;
  }): Promise<GatewayRefundResult>;
}

export interface AuthoritativeApplicationInfo {
  id: string;
  candidateId: string;
  applicationNumber: string;
  calculatedFeePaise: number;
  status: string;
}

export interface ApplicationQueryPort {
  getApplication(applicationId: string): Promise<AuthoritativeApplicationInfo | null>;
}

const ApplicationLookupSchema = z.object({
  id: z.string().uuid(),
  candidateId: z.string().uuid(),
  applicationNumber: z.string(),
  calculatedFeePaise: z.number().int().min(0),
  status: z.string(),
});

export class HttpPaymentGatewayClient implements PaymentGatewayPort {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async createOrder(input: {
    merchantOrderId: string;
    idempotencyKey: string;
    amountPaise: number;
    currency: string;
    callbackUrl: string;
  }): Promise<GatewayOrderResult> {
    try {
      const res = await fetch(`${this.baseUrl}/gateway/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 504) {
        return { outcome: 'TIMEOUT', error: 'Gateway returned 504' };
      }
      if (res.status === 503) {
        return { outcome: 'OUTAGE', error: 'Gateway returned 503' };
      }
      if (!res.ok) {
        return { outcome: 'OUTAGE', error: `Gateway unexpected status ${res.status}` };
      }

      const json = (await res.json()) as { gatewayOrderId: string };
      return { outcome: 'CREATED', gatewayOrderId: json.gatewayOrderId };
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        outcome: isTimeout ? 'TIMEOUT' : 'TIMEOUT',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async queryOrderStatus(merchantOrderId: string): Promise<GatewayStatusResult> {
    try {
      const res = await fetch(`${this.baseUrl}/gateway/orders/${merchantOrderId}`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 503) {
        return { found: false, outage: true };
      }
      if (res.status === 404) {
        return { found: false };
      }
      if (!res.ok) {
        return { found: false };
      }
      const data = (await res.json()) as {
        gatewayOrderId: string;
        gatewayTxId: string;
        status: 'SUCCEEDED' | 'FAILED';
        amountPaise: number;
      };
      return {
        found: true,
        gatewayOrderId: data.gatewayOrderId,
        gatewayTxId: data.gatewayTxId,
        status: data.status,
        amountPaise: data.amountPaise,
      };
    } catch {
      return { found: false, outage: true };
    }
  }

  async refundOrder(input: {
    gatewayOrderId: string;
    refundIdempotencyKey: string;
    amountPaise: number;
  }): Promise<GatewayRefundResult> {
    try {
      const res = await fetch(`${this.baseUrl}/gateway/refunds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 503) return { outcome: 'OUTAGE' };
      if (res.status === 404) return { outcome: 'NOT_FOUND' };
      if (!res.ok) return { outcome: 'OUTAGE' };
      const data = (await res.json()) as { gatewayRefundId?: string };
      if (!data.gatewayRefundId) return { outcome: 'OUTAGE' };
      return { outcome: 'SUCCEEDED', gatewayRefundId: data.gatewayRefundId };
    } catch {
      return { outcome: 'OUTAGE' };
    }
  }
}

export class HttpApplicationQueryClient implements ApplicationQueryPort {
  constructor(
    private readonly baseUrl: string,
    private readonly internalSecret: string,
  ) {}

  async getApplication(applicationId: string): Promise<AuthoritativeApplicationInfo | null> {
    const res = await fetch(`${this.baseUrl}/internal/applications/${applicationId}`, {
      headers: { 'x-internal-service-secret': this.internalSecret },
      signal: AbortSignal.timeout(3000),
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch authoritative application (${res.status})`);
    }
    return ApplicationLookupSchema.parse(await res.json());
  }
}
