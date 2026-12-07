import express from 'express';
import type { Request, Response } from 'express';

import {
  createAutomationAuthMiddleware,
  createAutomationErrorHandler,
  createAutomationJsonParser,
} from '@/modules/auth/index.js';
import { asyncHandler, fields, invalid, stringField } from '@/shared/utils.js';

import { sessionControlService } from './session-control.service.js';
import type { createSubmissionDispatcher } from './session-submissions.service.js';

function user(res: Response): number { return res.locals.sessionControlUserId as number; }

function id(req: Request): string { return stringField(req.params.sessionId, 'sessionId', true)!; }

function body(req: Request, allowed: string[]) { return fields(req.body ?? {}, allowed); }

/** API-key authenticated session automation routes, mounted independently of browser JWT routes. */
export function createSessionControlRouter(dispatcher: ReturnType<typeof createSubmissionDispatcher>) {
  const router = express.Router();
  router.use(createAutomationAuthMiddleware({
    localsKey: 'sessionControlUserId',
    unauthorizedMessage: 'A valid x-api-key is required.',
  }));
  // The CLI router is mounted directly, outside the browser routes' body parsers.
  // One million UTF-16 units may take six JSON bytes each when escaped.
  router.use(createAutomationJsonParser());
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
  router.use(createAutomationErrorHandler('[SessionControl]'));
  return router;
}
