import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, importSPKI, jwtVerify, type KeyLike } from 'jose';
import { AuthClaimsSchema, type AuthClaims, type Role } from '@pariksha/contracts';
import { setTraceActor } from './context.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthClaims;
    }
  }
}

export interface TokenVerifier {
  verifyAccessToken(token: string): Promise<AuthClaims>;
}

export async function createJwksOrPemVerifier(config: {
  issuer: string;
  audience: string;
  publicKeyPem?: string;
  jwksUrl?: string;
  clock?: { now(): Date };
}): Promise<TokenVerifier> {
  let staticKey: KeyLike | null = null;
  if (config.publicKeyPem) {
    staticKey = await importSPKI(config.publicKeyPem.replace(/\\n/g, '\n'), 'RS256');
  }
  const jwks = !staticKey && config.jwksUrl ? createRemoteJWKSet(new URL(config.jwksUrl)) : null;

  if (!staticKey && config.jwksUrl && process.env.NODE_ENV === 'production') {
    const parsedJwks = new URL(config.jwksUrl);
    const isLocal = parsedJwks.hostname === 'localhost' || parsedJwks.hostname === '127.0.0.1';
    if (parsedJwks.protocol !== 'https:' && !isLocal) {
      throw new Error('JWKS_URL must use HTTPS in production.');
    }
  }

  if (!staticKey && !jwks) {
    throw new Error('Either publicKeyPem or jwksUrl must be provided to createJwksOrPemVerifier.');
  }

  return {
    async verifyAccessToken(token: string): Promise<AuthClaims> {
      const options = {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ['RS256'] as string[],
        ...(config.clock ? { currentDate: config.clock.now() } : {}),
      };
      const verified = staticKey
        ? await jwtVerify(token, staticKey, options)
        : await jwtVerify(token, jwks!, options);
      return AuthClaimsSchema.parse(verified.payload);
    },
  };
}

export function sendHttpError(
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  res.status(status).json({
    error: {
      code,
      message,
      correlationId: req.correlationId ?? 'unknown',
      traceId: req.traceId ?? 'unknown',
      ...(details !== undefined ? { details } : {}),
    },
  });
}

export function createRequireAuth(verifier: TokenVerifier) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.header('authorization');
    if (!header || !header.startsWith('Bearer ')) {
      sendHttpError(req, res, 401, 'UNAUTHORIZED', 'Missing or malformed Bearer token.');
      return;
    }

    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      sendHttpError(req, res, 401, 'UNAUTHORIZED', 'Empty Bearer token.');
      return;
    }

    try {
      const claims = await verifier.verifyAccessToken(token);
      req.auth = claims;
      setTraceActor(claims.sub, claims.role);
      next();
    } catch {
      sendHttpError(req, res, 401, 'INVALID_TOKEN', 'Access token is invalid or expired.');
    }
  };
}

export function requireRoles(...allowedRoles: Role[]) {
  const allowed = new Set<Role>(allowedRoles);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      sendHttpError(req, res, 401, 'UNAUTHORIZED', 'Authentication is required.');
      return;
    }
    if (!allowed.has(req.auth.role)) {
      sendHttpError(
        req,
        res,
        403,
        'FORBIDDEN_ROLE',
        `Role ${req.auth.role} is not authorized to access this resource.`,
      );
      return;
    }
    next();
  };
}

export function requireCandidateIsolation(paramName: string = 'candidateId') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      sendHttpError(req, res, 401, 'UNAUTHORIZED', 'Authentication is required.');
      return;
    }

    const targetCandidateId = req.params[paramName];
    if (req.auth.role === 'CANDIDATE') {
      if (!req.auth.candidateId || req.auth.candidateId !== targetCandidateId) {
        sendHttpError(
          req,
          res,
          403,
          'CANDIDATE_ISOLATION_VIOLATION',
          'Candidates cannot access another candidate resource.',
        );
        return;
      }
    }

    next();
  };
}

export function requireInternalServiceSecret(expectedSecret: string) {
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  return (req: Request, res: Response, next: NextFunction): void => {
    const provided = req.header('x-internal-service-secret') ?? '';
    const providedBuf = Buffer.from(provided, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      sendHttpError(req, res, 403, 'FORBIDDEN_INTERNAL', 'Invalid internal service secret.');
      return;
    }
    next();
  };
}
