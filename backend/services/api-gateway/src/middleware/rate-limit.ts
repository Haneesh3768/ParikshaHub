import type { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { Clock } from '@pariksha/shared-config';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  redis?: Redis | null;
  clock: Clock;
}

export function createRateLimiter(options: RateLimiterOptions) {
  const memoryBuckets = new Map<string, { count: number; resetAtMs: number }>();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.path === '/healthz' || req.path === '/readyz' || req.path === '/metrics') {
      next();
      return;
    }

    const actorKey = req.auth?.sub ?? req.ip ?? 'anonymous';
    const nowMs = options.clock.nowMs();
    const windowBucket = Math.floor(nowMs / options.windowMs);
    const resetAtMs = (windowBucket + 1) * options.windowMs;
    const key = `ratelimit:gw:${actorKey}:${windowBucket}`;

    let count: number | null = null;

    if (options.redis && options.redis.status === 'ready') {
      try {
        count = await options.redis.incr(key);
        if (count === 1) {
          await options.redis.pexpire(key, options.windowMs);
        }
      } catch {
        count = null;
      }
    }

    if (count === null) {
      const existing = memoryBuckets.get(key);
      if (!existing || existing.resetAtMs <= nowMs) {
        count = 1;
        memoryBuckets.set(key, { count: 1, resetAtMs });
        if (memoryBuckets.size > 10_000) {
          memoryBuckets.clear();
        }
      } else {
        existing.count += 1;
        count = existing.count;
      }
    }

    const remaining = Math.max(0, options.maxRequests - count);
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAtMs / 1000)));

    if (count > options.maxRequests) {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests; retry after window reset.',
          correlationId: req.correlationId ?? 'unknown',
          traceId: req.traceId ?? 'unknown',
        },
      });
      return;
    }

    next();
  };
}
