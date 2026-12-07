import express from 'express';

import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { AssistantError, assistantStrings } from './agent-i18n.js';
import { agentService, bounded, command, parseExecution } from './agent.service.js';
import { openAssistantSession } from './agent-session.js';
import { taskEvents } from './agent-events.js';
import { agentWorkspace } from './agent-workspace.js';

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
  const mutate = (req: express.Request, body: Record<string, unknown>, apply: () => unknown) =>
    command(owner(req), 'web:' + bounded(body.requestId, 'requestId', 128), [req.path, body], apply);
  router.get(
    '/models',
    asyncHandler(async (req, res) => {
      const { provider } = parseExecution(
        { provider: req.query.provider },
        agentService.settings(owner(req)),
      );
      res.json(await providerModelsService.getProviderModels(provider));
    }),
  );
  router.get('/events', (req, res) => res.json(taskEvents(owner(req), positive(req.query.after, 0))));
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
  router.post(
    '/settings',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const body = plainBody(req);
      const selection = parseExecution(body, agentService.settings(user));
      await sessionControlService.validateModel(
        selection.provider,
        undefined,
        selection.model || undefined,
        selection.effort,
      );
      const settings = mutate(req, body, () => agentService.saveSettings(user, { ...body, ...selection }));
      void agentWorkspace.syncSettings(user).catch((error) => {
        console.warn('[Assistant] Could not sync settings markdown files:', error);
      });
      broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), user);
      res.json(settings);
    }),
  );
  router.post(
    '/session',
    asyncHandler(async (req, res) => {
      const binding = await openAssistantSession(owner(req));
      const details = sessionsService.getSessionDetailsById(binding.sessionId);
      res.json({ ...binding, details });
    }),
  );
  router.get('/tasks', (req, res) =>
    res.json(
      agentService.list(
        owner(req),
        req.query,
        positive(req.query.offset, 0),
        positive(req.query.limit, 200, 200),
      ),
    ),
  );
  router.get('/tasks/:id', (req, res) => res.json(agentService.detail(owner(req), String(req.params.id))));
  router.post(
    '/tasks/:id/commands',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const task = String(req.params.id);
      const body = plainBody(req);
      let input: Record<string, unknown> = body;
      if (input.action === 'directory') {
        input = { ...input, cwd: input.cwd === '' ? '' : await agentWorkspace.resolveDirectory(input.cwd, false) };
      }
      if (['model', 'execution'].includes(String(body.action))) {
        const selection = parseExecution(body, agentService.task(user, task));
        const model = await sessionControlService.validateModel(
          selection.provider,
          undefined,
          selection.model || undefined,
          selection.effort,
        );
        input = { ...input, ...selection, model };
      }
      res.json(mutate(req, body, () => agentService.change(user, task, input)));
    }),
  );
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
