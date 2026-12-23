import pino from 'pino';
import { getTraceContext } from './context.js';

export type Logger = pino.Logger;

export function createLogger(
  serviceName: string,
  level: string = process.env.LOG_LEVEL ?? 'info',
): Logger {
  return pino({
    name: serviceName,
    level,
    base: { service: serviceName },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-internal-service-secret"]',
        'req.headers["x-gateway-signature"]',
        'password',
        'passwordHash',
        'token',
        'accessToken',
        'refreshToken',
        'privateKey',
        'secret',
        'internalServiceSecret',
        'webhookSecret',
        '*.password',
        '*.secret',
        '*.internalServiceSecret',
        '*.webhookSecret',
      ],
      censor: '[REDACTED]',
    },
    mixin() {
      const ctx = getTraceContext();
      if (!ctx) {
        return {};
      }
      return {
        correlationId: ctx.correlationId,
        traceId: ctx.traceId,
        ...(ctx.actorId ? { actorId: ctx.actorId } : {}),
        ...(ctx.actorRole ? { actorRole: ctx.actorRole } : {}),
      };
    },
  });
}
