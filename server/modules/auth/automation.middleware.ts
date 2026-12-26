import type { NextFunction, Request, Response } from 'express';

import { apiKeysDb } from '@/modules/database/index.js';

/**
 * Authenticates Session Control and Roz reads with a per-user x-api-key.
 * A restricted router requires an explicit key grant and never updates last_used.
 */
export function createAutomationAuthMiddleware(options: {
  localsKey: string;
  unauthorizedMessage?: string;
  readOnlyKeyIds?: ReadonlySet<string>;
}) {
  const { localsKey, unauthorizedMessage = 'Authentication required.' } = options;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['x-api-key'];
    const account = typeof key === 'string' ? apiKeysDb.validateApiKey(key, !options.readOnlyKeyIds) : null;
    if (!account || !Number.isSafeInteger(Number(account.id))) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: unauthorizedMessage } });
      return;
    }
    if (options.readOnlyKeyIds && !options.readOnlyKeyIds.has(String(account.api_key_id))) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'API key not authorized for this resource.' } });
      return;
    }
    res.locals[localsKey] = Number(account.id);
    next();
  };
}
