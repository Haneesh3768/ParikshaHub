import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  createIdempotencyKey,
} from '../../../frontend/src/shared/api/client.js';

describe('Frontend centralized API client (apiRequest)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends Bearer token, Idempotency-Key, and parses JSON success responses', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, id: 'abc' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const out = await apiRequest<{ ok: boolean; id: string }>('/api/v1/test', {
      method: 'POST',
      token: 'jwt-123',
      idempotencyKey: 'pay:123',
      body: { amountPaise: 50000 },
    });

    expect(out).toEqual({ ok: true, id: 'abc' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/test');
    const headers = init?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer jwt-123');
    expect(headers.get('Idempotency-Key')).toBe('pay:123');
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('throws typed ApiError and triggers onUnauthorized on 401 responses', async () => {
    const onUnauthorized = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'INVALID_TOKEN', message: 'Access token expired.' },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(
      apiRequest('/api/v1/protected', { token: 'expired', onUnauthorized }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'INVALID_TOKEN',
      message: 'Access token expired.',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('handles non-JSON 502 HTML gateway errors cleanly without JSON parse crash', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        statusText: 'Bad Gateway',
      }),
    );

    try {
      await apiRequest('/api/v1/down');
      throw new Error('Expected ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(502);
      expect((err as ApiError).code).toBe('HTTP_502');
    }
  });

  it('generates prefixed unique idempotency keys', () => {
    const k1 = createIdempotencyKey('app-pay');
    const k2 = createIdempotencyKey('app-pay');
    expect(k1.startsWith('app-pay:')).toBe(true);
    expect(k1).not.toBe(k2);
  });
});
