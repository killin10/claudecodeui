import express from 'express';

import { createAutomationAuthMiddleware } from '@/modules/auth/index.js';
import { createAutomationErrorHandler, fields, invalid, pageSize, stringField } from '@/shared/index.js';

import { rozService } from './roz.service.js';

function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) invalid('Invalid task or run ID.');
  return value;
}

/** fork-bootstrap mounts only these reads for authenticated per-user API keys. */
export function rozReadRouter() {
  const router = express.Router();
  router.use(createAutomationAuthMiddleware({ localsKey: 'owner', recordUse: false }));
  router.get('/tasks', (req, res) => {
    const input = fields(req.query, ['search', 'status', 'since', 'until', 'maxItems', 'startingToken']);
    const filters = {
      query: stringField(input.search, 'search'),
      status: stringField(input.status, 'status'),
      since: stringField(input.since, 'since'),
      until: stringField(input.until, 'until'),
    };
    res.json(rozService.readTaskIndex(res.locals.owner, filters, pageSize(input.maxItems),
      stringField(input.startingToken, 'startingToken')));
  });
  router.get('/tasks/:id', (req, res) => {
    fields(req.query, []);
    res.json(rozService.readTaskStatus(res.locals.owner, identifier(req.params.id)));
  });
  router.get('/tasks/:id/runs', (req, res) => {
    const input = fields(req.query, ['maxItems', 'beforeRun']);
    const before = input.beforeRun === undefined ? undefined : identifier(input.beforeRun);
    res.json(rozService.readRunIndex(res.locals.owner, identifier(req.params.id), pageSize(input.maxItems), before));
  });
  // Do not fall through to browser middleware or the SPA for unknown paths or writes.
  router.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown read operation.' } }));
  router.use(createAutomationErrorHandler('[Roz read]'));
  return router;
}
