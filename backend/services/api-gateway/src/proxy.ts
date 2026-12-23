import type { Request, Response } from 'express';
import { sendHttpError } from '@pariksha/observability';

export async function proxyHttpRequest(
  req: Request,
  res: Response,
  targetUrl: string,
  timeoutMs = 60_000,
): Promise<void> {
  try {
    const headers = new Headers();
    const forwardHeaderNames = [
      'authorization',
      'content-type',
      'idempotency-key',
      'x-gateway-signature',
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

    let body: string | Uint8Array | undefined;
    if (hasBody) {
      if (contentType.includes('multipart/form-data')) {
        // Stream raw multipart payload straight through to downstream multer
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        body = new Uint8Array(Buffer.concat(chunks));
      } else if (req.body !== undefined) {
        body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : JSON.stringify(req.body);
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
      }
    }

    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const upstreamCt = upstream.headers.get('content-type');
    if (upstreamCt) {
      res.setHeader('Content-Type', upstreamCt);
    }
    const contentDisposition = upstream.headers.get('content-disposition');
    if (contentDisposition) {
      res.setHeader('Content-Disposition', contentDisposition);
    }
    const cardStatus = upstream.headers.get('x-admit-card-status');
    if (cardStatus) {
      res.setHeader('X-Admit-Card-Status', cardStatus);
    }

    const isBinary =
      upstreamCt !== null &&
      (upstreamCt.includes('application/pdf') ||
        upstreamCt.includes('application/octet-stream') ||
        upstreamCt.startsWith('image/'));

    if (isBinary) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status).send(buf);
    } else {
      const responseText = await upstream.text();
      res.status(upstream.status).send(responseText);
    }
  } catch {
    sendHttpError(
      req,
      res,
      502,
      'UPSTREAM_UNAVAILABLE',
      'The requested service is temporarily unavailable.',
    );
  }
}
