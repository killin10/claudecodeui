import express from 'express';

import { assistantStrings } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { AssistantError } from './agent-i18n.js';
import { agentService, bounded, command, parseExecution } from './agent.service.js';
import { defaultExecution, openAssistantSession } from './agent-session.js';
import { getAgentConversation } from './agent-conversation.js';
import { taskEvents } from './agent-events.js';
import { agentWorkspace } from './agent-workspace.js';
import { agentResources } from './agent-resources.js';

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
  const mutate = (req: express.Request, apply: () => unknown) =>
    command(owner(req), 'web:' + bounded(req.body?.requestId, 'requestId', 128), [req.path, req.body], apply);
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
  router.post('/workspace/preview', asyncHandler(async (req, res) =>
    res.json(await agentWorkspace.preview(owner(req), req.body.target))));
  router.post('/workspace/move', asyncHandler(async (req, res) =>
    res.json(await agentWorkspace.request(owner(req), req.body.target, req.body.source, req.body.renames))));
  router.get('/settings', (req, res) => res.json(agentService.settings(owner(req))));
  router.get('/resources', (req, res) => res.json(agentResources.list(owner(req))));
  router.post('/resources', (req, res) =>
    res
      .status(201)
      .json(
        mutate(req, () =>
          agentResources.add(
            owner(req),
            bounded(req.body.name, 'name', 200),
            bounded(req.body.body, 'text', 48000),
          ),
        ),
      ),
  );
  router.post(
    '/settings',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const selection = parseExecution(req.body, agentService.settings(user));
      await sessionControlService.validateModel(
        selection.provider,
        undefined,
        selection.model || undefined,
        selection.effort,
      );
      const settings = mutate(req, () => agentService.saveSettings(user, { ...req.body, ...selection }));
      broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), user);
      res.json(settings);
    }),
  );
  router.get('/messages', (req, res) =>
    res.json(
      agentService.messages(
        owner(req),
        '',
        positive(req.query.before, Number.MAX_SAFE_INTEGER),
        positive(req.query.limit, 200, 200),
      ),
    ),
  );
  router.post(
    '/session',
    asyncHandler(async (req, res) => {
      const binding = await openAssistantSession(owner(req));
      const details = sessionsService.getSessionDetailsById(binding.sessionId);
      res.json({ ...binding, details });
    }),
  );
  router.get('/conversation', (req, res) => res.json(getAgentConversation(owner(req))));
  router.post(
    '/messages',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const selection = await defaultExecution(user);
      return res
        .status(202)
        .json(
          mutate(req, () =>
            agentService.message(user, bounded(req.body.body, 'body'), selection, req.body.resourceIds),
          ),
        );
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
  router.get('/tasks/:id/artifacts/:artifactId', (req, res) => {
    const artifact = agentService
      .detail(owner(req), String(req.params.id))
      .artifacts.find((item) => item.id === req.params.artifactId);
    if (!artifact) throw new AssistantError('missingArtifactId', 404);
    res.json(artifact);
  });
  router.post('/tasks/:id/replies', (req, res) =>
    res.status(202).json(mutate(req, () => agentService.reply(owner(req), String(req.params.id), req.body))),
  );
  router.post(
    '/tasks/:id/commands',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const task = String(req.params.id);
      let input = req.body;
      if (input.action === 'directory') {
        input = { ...input, cwd: input.cwd === '' ? '' : await agentWorkspace.resolveDirectory(input.cwd, false) };
      }
      if (['model', 'execution'].includes(req.body.action)) {
        const selection = parseExecution(req.body, agentService.task(user, task));
        const model = await sessionControlService.validateModel(
          selection.provider,
          undefined,
          selection.model || undefined,
          selection.effort,
        );
        input = { ...input, ...selection, model };
      }
      res.json(mutate(req, () => agentService.change(user, task, input)));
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
