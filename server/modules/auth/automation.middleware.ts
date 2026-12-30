import type { NextFunction, Request, Response } from 'express';

import { apiKeysDb } from '@/modules/database/index.js';

/**
 * Authenticates Session Control and Roz reads with a per-user x-api-key.
 * Roz opts out of last_used updates so even successful reads never write.
 */
export function createAutomationAuthMiddleware(options: {
  localsKey: string;
  unauthorizedMessage?: string;
  recordUse?: boolean;
}) {
  const { localsKey, unauthorizedMessage = 'Authentication required.' } = options;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['x-api-key'];
    const account = typeof key === 'string' ? apiKeysDb.validateApiKey(key, options.recordUse) : null;
    if (!account || !Number.isSafeInteger(Number(account.id))) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: unauthorizedMessage } });
      return;
    }
    res.locals[localsKey] = Number(account.id);
    next();
  };
}
