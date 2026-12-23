import type { NextFunction, Request, Response } from 'express';
import { generateTraceId, runWithTraceContext } from './context.js';
import type { Logger } from './logger.js';
import type { ServiceMetrics } from './metrics.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      correlationId?: string;
      traceId?: string;
    }
  }
}

export function createTracingMiddleware(
  serviceName: string,
  logger: Logger,
  metrics?: ServiceMetrics,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incomingCorrelation = req.header('x-correlation-id')?.trim();
    const incomingTrace = req.header('x-trace-id')?.trim();
    const correlationId =
      incomingCorrelation && incomingCorrelation.length <= 128
        ? incomingCorrelation
        : generateTraceId();
    const traceId =
      incomingTrace && incomingTrace.length <= 128 ? incomingTrace : generateTraceId();

    req.correlationId = correlationId;
    req.traceId = traceId;
    res.setHeader('x-correlation-id', correlationId);
    res.setHeader('x-trace-id', traceId);

    const startNs = process.hrtime.bigint();

    runWithTraceContext({ correlationId, traceId }, () => {
      res.on('finish', () => {
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        const routePath = req.route?.path ? `${req.baseUrl}${req.route.path}` : '/unmatched';
        const statusStr = String(res.statusCode);

        metrics?.httpRequestsTotal.inc({
          service: serviceName,
          method: req.method,
          route: routePath,
          status: statusStr,
        });
        metrics?.httpRequestDurationSeconds.observe(
          {
            service: serviceName,
            method: req.method,
            route: routePath,
            status: statusStr,
          },
          durationSec,
        );

        logger.info(
          {
            method: req.method,
            path: req.originalUrl,
            statusCode: res.statusCode,
            durationMs: Math.round(durationSec * 1000 * 100) / 100,
          },
          'HTTP request completed',
        );
      });

      next();
    });
  };
}
