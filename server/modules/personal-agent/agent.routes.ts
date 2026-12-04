import express from 'express';

import { providerModelsService } from '@/modules/providers/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { agentService, bounded, command } from './agent.service.js';
import { openAssistantSession } from './agent-session.js';
import { getAgentConversation } from './agent-conversation.js';
import { agentResources } from './agent-resources.js';

/** Mounted by the composition root after authentication and bounded JSON parsing. */
export function agentRouter() {
  const router = express.Router();
  const positive = (value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER) => {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum)
      throw new AppError('Invalid page range.', { statusCode: 400 });
    return parsed;
  };
  const owner = (req: express.Request) => {
    const id = (req as express.Request & { user?: { id: number } }).user?.id;
    if (!Number.isSafeInteger(id)) throw new AppError('Login required.', { statusCode: 401 });
    return id!;
  };
  const mutate = (req: express.Request, apply: () => unknown) =>
    command(owner(req), 'web:' + bounded(req.body?.requestId, 'requestId', 128), [req.path, req.body], apply);
  router.get(
    '/models',
    asyncHandler(async (_req, res) => res.json(await providerModelsService.getProviderModels('opencode'))),
  );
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
  router.post('/settings', (req, res) =>
    res.json(mutate(req, () => agentService.saveSettings(owner(req), req.body))),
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
  router.post('/session', asyncHandler(async (req, res) => res.json(await openAssistantSession(owner(req)))));
  router.get('/conversation', (req, res) => res.json(getAgentConversation(owner(req))));
  router.post(
    '/messages',
    asyncHandler(async (req, res) => {
      const user = owner(req);
      const model =
        agentService.settings(user).model ||
        (await providerModelsService.getProviderModels('opencode')).DEFAULT;
      return res
        .status(202)
        .json(
          mutate(req, () =>
            agentService.message(
              user,
              bounded(req.body.body, 'body'),
              bounded(model, 'cloud model', 256),
              req.body.resourceIds,
            ),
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
    if (!artifact) throw new AppError('Artifact not found.', { statusCode: 404 });
    res.json(artifact);
  });
  router.post('/tasks/:id/replies', (req, res) =>
    res.status(202).json(mutate(req, () => agentService.reply(owner(req), String(req.params.id), req.body))),
  );
  router.post('/tasks/:id/commands', (req, res) =>
    res.json(mutate(req, () => agentService.change(owner(req), String(req.params.id), req.body))),
  );
  return router;
}
