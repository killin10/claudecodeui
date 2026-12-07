import express from 'express';
import type { Request, Response } from 'express';

import { apiKeysDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { sessionControlService } from './session-control.service.js';
import { createSubmissionDispatcher } from './session-submissions.service.js';
import { fields, invalid, stringField } from './session-control.validation.js';

/** One dispatcher for the API router and server startup. */
export const submissionDispatcher = createSubmissionDispatcher(providerRuntimeService);

function user(res: Response): number { return res.locals.sessionControlUserId as number; }

function id(req: Request): string { return stringField(req.params.sessionId, 'sessionId', true)!; }

function body(req: Request, allowed: string[]) { return fields(req.body ?? {}, allowed); }

/** API-key authenticated session automation routes, mounted independently of browser JWT routes. */
export function createSessionControlRouter(dispatcher = submissionDispatcher) {
  const router = express.Router();
  router.use((req, res, next) => {
    const key = req.headers['x-api-key'];
    const account = typeof key === 'string' ? apiKeysDb.validateApiKey(key) : null;
    if (!account) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'A valid x-api-key is required.' } });
      return;
    }
    res.locals.sessionControlUserId = account.id;
    next();
  });
  // The CLI router is mounted directly, outside the browser routes' body parsers.
  // One million UTF-16 units may take six JSON bytes each when escaped.
  const parseJson = express.json({ limit: '6mb' });
  router.use((req, res, next) => {
    parseJson(req, res, (error) => {
      if (!error) return next();
      const status = error.status ?? 400;
      next(new AppError(status === 413 ? 'Request body is too large.' : 'Invalid JSON request body.', {
        code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_ARGUMENT', statusCode: status,
      }));
    });
  });
  router.get('/sessions', asyncHandler(async (req, res) => {
    const input = fields(req.query, ['provider', 'projectPath', 'search', 'archiveState', 'executionState', 'maxItems', 'startingToken']);
    res.json(await sessionControlService.list(user(res), input));
  }));
  router.post('/sessions', asyncHandler(async (req, res) => {
    const input = body(req, ['provider', 'projectPath', 'model', 'effort', 'title', 'permissionMode', 'clientToken']);
    if (input.permissionMode !== undefined && !['default', 'auto', 'plan', 'accept-edits', 'bypass-permissions'].includes(String(input.permissionMode))) {
      invalid('permissionMode must be one of: default, auto, plan, accept-edits, bypass-permissions.');
    }
    res.status(201).json(await sessionControlService.create(user(res), input));
  }));
  router.get('/sessions/:sessionId', asyncHandler(async (req, res) => res.json(await sessionControlService.show(user(res), id(req)))));
  router.post('/sessions/:sessionId/messages', asyncHandler(async (req, res) => {
    res.status(202).json(await sessionControlService.send(user(res), id(req), body(req, ['message', 'effort', 'ifBusy', 'clientToken'])));
    void dispatcher.poll().catch((error) => console.error('[SessionControl] Dispatch failed', error));
  }));
  router.get('/sessions/:sessionId/messages', asyncHandler(async (req, res) => {
    res.json(await sessionControlService.messages(user(res), id(req), fields(req.query, ['maxItems', 'startingToken'])));
  }));
  for (const action of ['archive', 'restore'] as const) {
    router.post(`/sessions/:sessionId/${action}`, asyncHandler(async (req, res) => {
      body(req, []);
      res.json(await sessionControlService.change(user(res), id(req), action));
    }));
  }
  router.delete('/sessions/:sessionId', asyncHandler(async (req, res) => {
    const input = fields(req.query, ['permanent']);
    if (input.permanent !== 'true') {
      invalid('permanent=true is required.');
    }
    res.json(await sessionControlService.change(user(res), id(req), 'delete'));
  }));
  router.get('/sessions/:sessionId/submissions/:submissionId', asyncHandler(async (req, res) => {
    res.json(sessionControlService.submission(user(res), id(req), stringField(req.params.submissionId, 'submissionId', true)!));
  }));
  router.post('/sessions/:sessionId/submissions/:submissionId/cancel', asyncHandler(async (req, res) => {
    body(req, []);
    res.json(await dispatcher.cancel(user(res), id(req), stringField(req.params.submissionId, 'submissionId', true)!));
  }));
  router.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    const known = error instanceof AppError;
    res.status(known ? error.statusCode : 500).json({ error: { code: known ? error.code : 'INTERNAL_ERROR', message: known ? error.message : 'Internal server error.' } });
    if (!known) {
      console.error('[SessionControl]', error);
    }
  });
  return router;
}
