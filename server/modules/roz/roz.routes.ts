import { randomUUID } from 'node:crypto';

import express from 'express';

import { AppError, asyncHandler } from '@/shared/index.js';

import {
  executeTaskCommand,
  listRozModels,
  openRozSessionWithDetails,
  saveValidatedSettings,
} from './roz-actions.js';
import { rozConsolidation } from './roz-consolidation.service.js';
import { rozDigestWorker } from './roz-digest-worker.js';
import { rozDigestService } from './roz-digest.service.js';
import { archivedMainTurns, taskEvents } from './roz-events.js';
import { followups } from './roz-followups.service.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { rozContext } from './roz-context-store.js';
import { rozWorkspace } from './roz-workspace.js';
import { readTaskDiff, readTaskDiffFile } from './roz-task-diff.js';
import { previewCleanup } from './roz-cleanup.js';
import { rozThreads } from './roz-threads.service.js';
import { rozService } from './roz.service.js';

/** Mounted by the composition root after authentication and bounded JSON parsing. */
export function rozRouter() {
  const router = express.Router();
  const positive = (value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER) => {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum)
      throw new RozError('badRange', 400);
    return parsed;
  };
  const owner = (req: express.Request) => {
    const id = (req as express.Request & { user?: { id: number } }).user?.id;
    if (!Number.isSafeInteger(id)) throw new RozError('loginRequired', 401);
    return id!;
  };
  const plainBody = (req: express.Request): Record<string, unknown> => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new RozError('invalidField', 400, { name: 'body', max: 50000 });
    }
    return req.body as Record<string, unknown>;
  };

  router.get('/models', asyncHandler(async (req, res) =>
    res.json(
      await listRozModels(
        owner(req),
        req.query.provider,
        typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined,
      ),
    )));
  router.use('/followups', (_req,res,next) => {
    res.set('Cache-Control','no-store');
    next();
  });
  const followupId = (value: string) => /^\d+$/.test(value) && String(Number(value)) === value ? Number(value) : NaN;
  router.get('/followups', (req,res) => res.json(followups.list(owner(req))));
  router.post('/followups/resolve', (req,res) => res.json(followups.resolve(owner(req),plainBody(req))));
  router.get('/followups/:id/source', (req,res) => res.json(followups.source(owner(req),followupId(req.params.id))));
  router.post('/followups', asyncHandler(async (req,res) => {
    res.json(await followups.write(owner(req),plainBody(req)));
  }));
  router.patch('/followups/:id', asyncHandler(async (req,res) => {
    res.json(await followups.write(owner(req),plainBody(req),followupId(String(req.params.id))));
  }));
  const thread = (value: unknown) => {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new RozError('badRange',400);
    return value;
  };
  router.get('/threads',(req,res)=>{
    const {state='open'} = req.query;
    const limit = positive(req.query.limit,30,100);
    if (!limit || (state!=='open' && state!=='archived')) throw new RozError('badRange',400);
    res.json(rozThreads.list(owner(req),state==='archived',limit,positive(req.query.offset,0)));
  });
  router.post('/threads',(req,res)=>res.json(rozThreads.create(owner(req),plainBody(req))));
  router.get('/threads/:id',(req,res)=>res.json(rozThreads.detail(owner(req),req.params.id)));
  router.get('/threads/:id/history',(req,res)=>res.json(
    rozThreads.history(owner(req),req.params.id,positive(req.query.before,Number.MAX_SAFE_INTEGER))));
  router.patch('/threads/:id',asyncHandler(async(req,res)=>res.json(
    await rozThreads.mutate(owner(req),String(req.params.id),'rename',plainBody(req)))));
  for (const action of ['archive','restore'] as const) {
    router.post('/threads/:id/'+action,asyncHandler(async(req,res)=>res.json(
      await rozThreads.mutate(owner(req),String(req.params.id),action,plainBody(req)))));
  }
  router.get('/presence',(req,res)=>res.json(rozThreads.presence(owner(req))));
  router.get('/events/:id/location',(req,res)=>res.json(rozThreads.location(owner(req),positive(req.params.id,0))));
  router.get('/events', (req, res) => res.json(taskEvents(owner(req), positive(req.query.after, 0),
    thread(req.query.threadId), positive(req.query.through, Number.MAX_SAFE_INTEGER))));
  router.get('/sessions/:session/task', (req, res) => res.json(
    rozService.taskSession(owner(req), req.params.session, req.query.optional === '1'),
  ));
  router.get('/sessions/:session/archive', (req, res) => res.json(
    archivedMainTurns(owner(req), req.params.session, positive(req.query.before, Number.MAX_SAFE_INTEGER), 50),
  ));
  router.get('/workspace', (req, res) => res.json(rozWorkspace.status(owner(req))));
  router.post('/workspace/preview', asyncHandler(async (req, res) => {
    const body = plainBody(req);
    res.json(await rozWorkspace.preview(owner(req), body.target));
  }));
  router.post('/workspace/move', asyncHandler(async (req, res) => {
    const body = plainBody(req);
    const renames = body.renames === undefined
      ? undefined
      : body.renames && typeof body.renames === 'object' && !Array.isArray(body.renames)
        ? (body.renames as Record<string, unknown>)
        : (() => { throw new RozError('invalidField', 400, { name: 'renames', max: 50000 }); })();
    res.json(await rozWorkspace.request(owner(req), body.target, body.source, renames));
  }));
  router.get('/settings', (req, res) => res.json(rozService.settings(owner(req), true)));
  router.get('/consolidation/status', (req,res) => res.json(rozDigestWorker.consolidationStatus(owner(req))));
  router.post('/consolidation/run', asyncHandler(async (req,res) => {
    await rozDigestWorker.runNow(owner(req));
    res.status(202).json({accepted:true});
  }));
  router.post('/consolidation/undo', (req,res) => res.json(rozConsolidation.undo(owner(req))));
  router.get('/context/history', (req,res) => res.json(rozContext.history(owner(req))));
  router.get('/context/history/:id/diff', (req,res) => res.json(rozContext.historyDiff(owner(req), req.params.id)));
  router.post('/context/history/:id/restore', (req,res) => res.json(rozContext.restore(owner(req), req.params.id)));
  router.get('/digests/status', (req,res)=>res.json(rozDigestService.status(owner(req))));
  router.get('/digests/items', (req,res) => {
    const id = owner(req), filter = req.query.status ?? 'all';
    const limit = positive(req.query.limit,30);
    if (!limit || typeof filter!=='string' || !['all','ready','pending','failed','excluded'].includes(filter))
      throw new RozError('badRange',400);
    res.json({items:rozDigestService.items(id,filter,Math.min(limit,100))});
  });
  router.post('/digests/sessions/:sessionId/rerun',(req,res) => {
    rozDigestWorker.rerun(owner(req),req.params.sessionId);
    res.status(202).json({accepted:true});
  });
  router.get('/digests/sessions/:sessionId',(req,res) => {
    res.json(rozDigestService.exclusion(owner(req),req.params.sessionId));
  });
  router.patch('/digests/sessions/:sessionId',(req,res) => {
    const id = owner(req), {excluded} = plainBody(req);
    if (excluded!==null && typeof excluded!=='boolean') throw new RozError('invalidField',400,{name:'excluded',max:1});
    res.json(rozDigestService.control(id,req.params.sessionId,excluded));
  });
  router.post('/digests/backfill', (req,res)=>{
    const id=owner(req), body=plainBody(req);
    const days=body.days === undefined ? undefined : positive(body.days,7,365);
    if (days===0 || (body.retryFailed!==undefined && typeof body.retryFailed!=='boolean')) throw new RozError('badRange',400);
    rozDigestService.requireEnabled(id);
    rozDigestWorker.backfill(id,days,body.retryFailed===true);
    res.status(202).json({accepted:true});
  });
  router.put('/settings', asyncHandler(async (req, res) =>
    res.json(await saveValidatedSettings(owner(req), { requestId: randomUUID(), ...plainBody(req) }))));
  router.get('/memory/:topic', (req, res) => res.json(rozContext.read(owner(req), req.params.topic)));
  router.put('/memory/:topic', (req, res) => {
    const { content, version } = plainBody(req);
    res.json(rozContext.update(owner(req), 'memory', {
      topic: req.params.topic, mode: 'replace', content, version, summary: 'Settings: save topic',
    }));
  });
  router.delete('/memory/:topic', (req, res) => {
    res.json(rozContext.update(owner(req), 'memory', {
      topic: req.params.topic, mode: 'delete', version: req.body?.version, summary: 'Settings: delete topic',
    }));
  });
  router.post('/settings', asyncHandler(async (req, res) =>
    res.json(await saveValidatedSettings(owner(req), plainBody(req)))));
  router.post('/session', asyncHandler(async (req, res) =>
    res.json(await openRozSessionWithDetails(owner(req),thread(req.body?.threadId)))));
  router.get('/task-list', (req, res) => {
    const { scope = 'all', query = '' } = req.query;
    if (typeof query !== 'string' || (scope !== 'all' && scope !== 'active' && scope !== 'attention'
      && scope !== 'scheduled' && scope !== 'paused' && scope !== 'closed')) throw new RozError('badRange', 400);
    const limit = positive(req.query.limit, 30, 300);
    if (!limit) throw new RozError('badRange', 400);
    res.json(rozService.taskList(owner(req), query, scope, positive(req.query.offset, 0), limit));
  });
  router.get('/tasks', (req, res) => {
    const filters = {
      query: typeof req.query.query === 'string' ? req.query.query : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      since: typeof req.query.since === 'string' ? req.query.since : undefined,
      until: typeof req.query.until === 'string' ? req.query.until : undefined,
    };
    res.json(
      rozService.list(
        owner(req),
        filters,
        positive(req.query.offset, 0),
        positive(req.query.limit, 200, 200),
      ),
    );
  });
  router.get('/tasks/:id', (req, res) => {
    const { beforeRun } = req.query;
    if (beforeRun === undefined) return res.json({ ...rozService.detail(owner(req), req.params.id), serverNow: Date.now() });
    if (typeof beforeRun !== 'string' || !beforeRun.trim() || beforeRun.length > 128) throw new RozError('badRange', 400);
    return res.json(rozService.olderRuns(owner(req), req.params.id, beforeRun));
  });
  router.get('/tasks/:id/diff', asyncHandler(async (req, res) => {
    const task = rozService.task(owner(req), String(req.params.id));
    const { scope } = req.query;
    if (Object.keys(req.query).some(key => key !== 'scope') || (scope !== undefined && scope !== 'last_commit'))
      throw new RozError('badRange', 400);
    res.set('Cache-Control', 'no-store').json(await readTaskDiff(task, scope));
  }));
  router.get('/tasks/:id/diff/file', asyncHandler(async (req, res) => {
    const task = rozService.task(owner(req), String(req.params.id));
    const { scope, path } = req.query;
    if (Object.keys(req.query).some(key => key !== 'scope' && key !== 'path') ||
        (scope !== undefined && scope !== 'last_commit') || typeof path !== 'string')
      throw new RozError('badRange', 400);
    res.set('Cache-Control', 'no-store').json(await readTaskDiffFile(task, path, scope));
  }));
  router.get('/tasks/:id/worktree/cleanup', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await previewCleanup(owner(req), String(req.params.id)));
  }));
  router.post('/tasks/:id/commands', asyncHandler(async (req, res) =>
    res.json(await executeTaskCommand(owner(req), String(req.params.id), plainBody(req)))));

  router.use((error: unknown, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (error instanceof AppError) {
      const userId = (req as express.Request & { user?: { id: number } }).user?.id;
      if (error instanceof RozError) error.message = error.messageFor(userId);
      else if (error.code === 'INVALID_MODEL') error.message = rozStrings(userId).invalidModel;
      else if (error.code === 'INVALID_EFFORT') error.message = rozStrings(userId).invalidEffort;
    }
    next(error);
  });
  return router;
}
