import type { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { Clock } from '@pariksha/shared-config';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  redis?: Redis | null;
  clock: Clock;
}

const ATOMIC_INCR_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

function extractUnverifiedSubForRateKey(req: Request): string | null {
  if (req.auth?.sub) return req.auth.sub;
  const auth = req.header('authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  const parts = auth.slice(7).split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      sub?: unknown;
    };
    return typeof decoded.sub === 'string' && decoded.sub.length > 0 ? decoded.sub : null;
  } catch {
    return null;
  }
}

export function createRateLimiter(options: RateLimiterOptions) {
  const memoryBuckets = new Map<string, { count: number; resetAtMs: number }>();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.path === '/healthz' || req.path === '/readyz' || req.path === '/metrics') {
      next();
      return;
    }

    const actorKey =
      req.auth?.sub ??
      (extractUnverifiedSubForRateKey(req) ? `tok:${extractUnverifiedSubForRateKey(req)}` : null) ??
      req.ip ??
      'anonymous';
    const nowMs = options.clock.nowMs();
    const windowBucket = Math.floor(nowMs / options.windowMs);
    const resetAtMs = (windowBucket + 1) * options.windowMs;
    const key = `ratelimit:gw:${actorKey}:${windowBucket}`;

    let count: number | null = null;

    if (options.redis && options.redis.status === 'ready') {
      try {
        const resVal = await options.redis.eval(
          ATOMIC_INCR_SCRIPT,
          1,
          key,
          String(options.windowMs),
        );
        count = Number(resVal);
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
          for (const [k, v] of memoryBuckets) {
            if (v.resetAtMs <= nowMs) memoryBuckets.delete(k);
          }
          if (memoryBuckets.size > 10_000) {
            const oldestKey = memoryBuckets.keys().next().value;
            if (oldestKey) memoryBuckets.delete(oldestKey);
          }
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
