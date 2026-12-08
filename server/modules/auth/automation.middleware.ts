import type { NextFunction, Request, Response } from 'express';

import { apiKeysDb } from '@/modules/database/index.js';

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
