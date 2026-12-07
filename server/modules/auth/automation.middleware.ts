import express, { type NextFunction, type Request, type Response } from 'express';

import { apiKeysDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

/**
 * Authenticates automation routes using either an already-verified browser JWT user
 * or a per-user `x-api-key` header. Used by `schedules` and `session-control` routers.
 */
export function createAutomationAuthMiddleware(options: {
  browser?: boolean;
  localsKey: string;
  unauthorizedMessage?: string;
}) {
  const { browser = false, localsKey, unauthorizedMessage = 'Authentication required.' } = options;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['x-api-key'];
    const account = browser
      ? (req as Request & { user?: { id: number } }).user
      : typeof key === 'string'
        ? apiKeysDb.validateApiKey(key)
        : null;
    if (!account || !Number.isSafeInteger(Number(account.id))) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: unauthorizedMessage } });
      return;
    }
    res.locals[localsKey] = Number(account.id);
    next();
  };
}

/**
 * Parses JSON bodies for CLI-mounted automation routers that sit outside the browser body parser.
 * Used by `schedules` and `session-control` routers.
 */
export function createAutomationJsonParser(limit = '6mb') {
  const parseJson = express.json({ limit });
  return (req: Request, res: Response, next: NextFunction) => {
    parseJson(req, res, (error) => {
      if (!error) return next();
      const status = (error as { status?: number }).status ?? 400;
      next(new AppError(status === 413 ? 'Request body is too large.' : 'Invalid JSON request body.', {
        code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_ARGUMENT',
        statusCode: status,
      }));
    });
  };
}

/**
 * Formats structured `{ error: { code, message } }` responses for automation routers.
 * Used by `schedules` and `session-control` routers.
 */
export function createAutomationErrorHandler(logPrefix: string) {
  return (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof AppError;
    if (!known) console.error(logPrefix, error);
    res.status(known ? error.statusCode : 500).json({
      error: {
        code: known ? error.code : 'INTERNAL_ERROR',
        message: known ? error.message : 'Internal server error.',
      },
    });
  };
}
