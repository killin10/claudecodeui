import express from 'express';

import { asyncHandler } from '@/shared/index.js';

import { handleAssistantMcpJsonRpc } from './agent-mcp.js';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Loopback-only Express router for external provider subprocesses invoking Personal Agent MCP tools.
 * Mounted by `server/index.ts` via `personal-agent/index.ts`.
 */
export function agentMcpRouter() {
  const router = express.Router();
  router.use((req, res, next) => {
    const remoteAddress = req.socket?.remoteAddress;
    if (!remoteAddress || !LOOPBACK_ADDRESSES.has(remoteAddress)) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  router.post('/', asyncHandler(async (req, res) => {
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') ?? '');
    if (!bearer) {
      res.sendStatus(401);
      return;
    }
    const response = await handleAssistantMcpJsonRpc(bearer[1], req.body ?? {});
    if (response.payload === undefined) {
      res.sendStatus(response.status);
      return;
    }
    res.status(response.status).json(response.payload);
  }));
  router.all('/', (_req, res) => {
    res.sendStatus(405);
  });
  return router;
}
