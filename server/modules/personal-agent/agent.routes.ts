import express from 'express';

import { AppError, asyncHandler } from '@/shared/index.js';

import {
  executeTaskCommand,
  listAssistantModels,
  openAssistantSessionWithDetails,
  saveValidatedSettings,
} from './agent-actions.js';
import { agentDigestWorker } from './agent-digest-worker.js';
import { agentDigestService } from './agent-digest.service.js';
import { archivedMainTurns, mainPresence, taskEvents } from './agent-events.js';
import { AssistantError, assistantStrings } from './agent-i18n.js';
import { agentWorkspace } from './agent-workspace.js';
import { agentService } from './agent.service.js';

/** Mounted by the composition root after authentication and bounded JSON parsing. */
export function agentRouter() {
  const router = express.Router();
  const positive = (value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER) => {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum)
      throw new AssistantError('badRange', 400);
    return parsed;
  };
  const owner = (req: express.Request) => {
    const id = (req as express.Request & { user?: { id: number } }).user?.id;
    if (!Number.isSafeInteger(id)) throw new AssistantError('loginRequired', 401);
    return id!;
  };
  const plainBody = (req: express.Request): Record<string, unknown> => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new AssistantError('invalidField', 400, { name: 'body', max: 50000 });
    }
    return req.body as Record<string, unknown>;
  };

  router.get('/models', asyncHandler(async (req, res) =>
    res.json(
      await listAssistantModels(
        owner(req),
        req.query.provider,
        typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined,
      ),
    )));
  router.get('/presence', (req, res) => res.json(mainPresence(owner(req))));
  router.get('/events', (req, res) => res.json(taskEvents(owner(req), positive(req.query.after, 0))));
  router.get('/sessions/:session/task', (req, res) => res.json(agentService.taskSession(owner(req), req.params.session)));
  router.get('/sessions/:session/archive', (req, res) => res.json(
    archivedMainTurns(owner(req), req.params.session, positive(req.query.before, Number.MAX_SAFE_INTEGER), 50),
  ));
  router.get('/workspace', (req, res) => res.json(agentWorkspace.status(owner(req))));
  router.post('/workspace/preview', asyncHandler(async (req, res) => {
    const body = plainBody(req);
    res.json(await agentWorkspace.preview(owner(req), body.target));
  }));
  router.post('/workspace/move', asyncHandler(async (req, res) => {
    const body = plainBody(req);
    const renames = body.renames === undefined
      ? undefined
      : body.renames && typeof body.renames === 'object' && !Array.isArray(body.renames)
        ? (body.renames as Record<string, unknown>)
        : (() => { throw new AssistantError('invalidField', 400, { name: 'renames', max: 50000 }); })();
    res.json(await agentWorkspace.request(owner(req), body.target, body.source, renames));
  }));
  router.get('/settings', (req, res) => res.json(agentService.settings(owner(req))));
  router.get('/digests/status', (req,res)=>res.json(agentDigestService.status(owner(req))));
  router.post('/digests/backfill', (req,res)=>{
    const id=owner(req), body=plainBody(req);
    const days=body.days === undefined ? undefined : positive(body.days,7,365);
    if (days===0 || (body.retryFailed!==undefined && typeof body.retryFailed!=='boolean')) throw new AssistantError('badRange',400);
    if (!agentService.settings(id).digest?.enabled) throw new AssistantError('invalidField',400,{name:'digest.enabled',max:1});
    agentDigestWorker.backfill(id,days,body.retryFailed===true);
    res.status(202).json({accepted:true});
  });
  router.post('/settings', asyncHandler(async (req, res) =>
    res.json(await saveValidatedSettings(owner(req), plainBody(req)))));
  router.post('/session', asyncHandler(async (req, res) =>
    res.json(await openAssistantSessionWithDetails(owner(req)))));
  router.get('/tasks', (req, res) => {
    const filters = {
      query: typeof req.query.query === 'string' ? req.query.query : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      since: typeof req.query.since === 'string' ? req.query.since : undefined,
      until: typeof req.query.until === 'string' ? req.query.until : undefined,
    };
    res.json(
      agentService.list(
        owner(req),
        filters,
        positive(req.query.offset, 0),
        positive(req.query.limit, 200, 200),
      ),
    );
  });
  router.get('/tasks/:id', (req, res) => res.json(agentService.detail(owner(req), String(req.params.id))));
  router.post('/tasks/:id/commands', asyncHandler(async (req, res) =>
    res.json(await executeTaskCommand(owner(req), String(req.params.id), plainBody(req)))));

  router.use((error: unknown, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (error instanceof AppError) {
      const userId = (req as express.Request & { user?: { id: number } }).user?.id;
      if (error instanceof AssistantError) error.message = error.messageFor(userId);
      else if (error.code === 'INVALID_MODEL') error.message = assistantStrings(userId).invalidModel;
      else if (error.code === 'INVALID_EFFORT') error.message = assistantStrings(userId).invalidEffort;
    }
    next(error);
  });
  return router;
}
