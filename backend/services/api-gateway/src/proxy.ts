import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { Request, Response } from 'express';
import { sendHttpError } from '@pariksha/observability';

interface BreakerState {
  failures: number;
  openedAtMs: number | null;
}

const breakers = new Map<string, BreakerState>();
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_RESET_MS = 15_000;

function getOrigin(targetUrl: string): string {
  try {
    return new URL(targetUrl).origin;
  } catch {
    return targetUrl;
  }
}

export async function proxyHttpRequest(
  req: Request,
  res: Response,
  targetUrl: string,
  timeoutMs = 30_000,
): Promise<void> {
  const origin = getOrigin(targetUrl);
  const state = breakers.get(origin);
  if (state?.openedAtMs && Date.now() - state.openedAtMs < BREAKER_RESET_MS) {
    sendHttpError(req, res, 503, 'CIRCUIT_OPEN', 'Upstream service temporarily paused.');
    return;
  }

  try {
    const headers = new Headers();
    const forwardHeaderNames = [
      'authorization',
      'content-type',
      'idempotency-key',
      'x-gateway-signature',
      'accept',
      'if-none-match',
    ];
    for (const name of forwardHeaderNames) {
      const value = req.header(name);
      if (value) {
        headers.set(name, value);
      }
    }

    if (req.correlationId) headers.set('x-correlation-id', req.correlationId);
    if (req.traceId) headers.set('x-trace-id', req.traceId);

    const method = req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const contentType = (req.header('content-type') ?? '').toLowerCase();
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

    let body: RequestInit['body'];
    let needsDuplex = false;
    if (hasBody) {
      if (contentType.includes('multipart/form-data')) {
        // Stream raw multipart payload straight through without buffering into RAM
        body = Readable.toWeb(req) as unknown as RequestInit['body'];
        needsDuplex = true;
      } else if (rawBody && rawBody.length > 0) {
        body = new Uint8Array(rawBody);
      } else if (req.body !== undefined) {
        body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : JSON.stringify(req.body);
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
      }
    }

    const fetchInit: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      ...(needsDuplex ? { duplex: 'half' } : {}),
    };
    const upstream = await fetch(targetUrl, fetchInit);

    if (upstream.status >= 502 && upstream.status <= 504) {
      const nextFailures = (state?.failures ?? 0) + 1;
      breakers.set(origin, {
        failures: nextFailures,
        openedAtMs: nextFailures >= BREAKER_FAILURE_THRESHOLD ? Date.now() : null,
      });
    } else if (state) {
      breakers.delete(origin);
    }

    const upstreamCt = upstream.headers.get('content-type');
    if (upstreamCt) res.setHeader('Content-Type', upstreamCt);
    const contentDisposition = upstream.headers.get('content-disposition');
    if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition);
    const cardStatus = upstream.headers.get('x-admit-card-status');
    if (cardStatus) res.setHeader('X-Admit-Card-Status', cardStatus);
    const etag = upstream.headers.get('etag');
    if (etag) res.setHeader('ETag', etag);

    const isBinary =
      upstreamCt !== null &&
      (upstreamCt.includes('application/pdf') ||
        upstreamCt.includes('application/octet-stream') ||
        upstreamCt.startsWith('image/'));

    if (isBinary && upstream.body) {
      res.status(upstream.status);
      const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
      });
      nodeStream.pipe(res);
    } else {
      const responseText = await upstream.text();
      res.status(upstream.status).send(responseText);
    }
  } catch {
    const nextFailures = (state?.failures ?? 0) + 1;
    breakers.set(origin, {
      failures: nextFailures,
      openedAtMs: nextFailures >= BREAKER_FAILURE_THRESHOLD ? Date.now() : null,
    });
    sendHttpError(
      req,
      res,
      502,
      'UPSTREAM_UNAVAILABLE',
      'The requested service is temporarily unavailable.',
    );
  }
}
