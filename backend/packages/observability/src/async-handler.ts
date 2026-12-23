import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Wraps async Express 4 handlers so rejected promises always flow into
 * the central error middleware instead of hanging or crashing the process.
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}
