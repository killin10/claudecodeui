import express, { type Request, type Response } from 'express';

import { piApprovalStore } from '@/modules/providers/list/pi/pi-permissions.js';
import {
  opencodeSettingsPermissionsService,
  parseOpenCodePermissionsSaveInput,
  parseOpenCodeSavedApprovalChangeInput,
} from '@/modules/providers/services/opencode-settings-permissions.service.js';
import { providerSubscriptionUsageService } from '@/modules/providers/services/provider-subscription-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

const router = express.Router();

const readAuthenticatedUserId = (req: Request): number => {
  const userId = Number((req as Request & { user?: { id?: unknown } }).user?.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new AppError('Authentication is required.', { code: 'UNAUTHORIZED', statusCode: 401 });
  }
  return userId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const parseSessionId = (rawSessionId: string | string[] | undefined): string => {
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
  if (!sessionId) {
    throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
  }
  return sessionId;
};

router.param('sessionId', (req, res, next, id: string) => {
  if (!sessionsService.canAccessSession(id, (req as Request & { user?: { id: number } }).user?.id)) {
    res.sendStatus(404);
    return;
  }
  next();
});

router.get(
  '/subscription-usage',
  asyncHandler(async (req: Request, res: Response) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const provider = req.query.provider;
    if (provider !== undefined) {
      const parsedProvider = providerSubscriptionUsageService.parseProvider(provider);
      const usage = await providerSubscriptionUsageService.getProviderUsage(parsedProvider, refresh);
      res.json(createApiSuccessResponse(usage));
      return;
    }
    res.json(createApiSuccessResponse(await providerSubscriptionUsageService.getSubscriptionUsage({ refresh })));
  }),
);

router.get(
  '/opencode/sessions/:sessionId/agent',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(opencodeSettingsPermissionsService.readSessionAgent(parseSessionId(req.params.sessionId))));
  }),
);

router.get(
  '/opencode/settings-permissions',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(
      createApiSuccessResponse(
        await opencodeSettingsPermissionsService.read(readOptionalQueryString(req.query.workspacePath)),
      ),
    );
  }),
);

router.put(
  '/opencode/settings-permissions',
  asyncHandler(async (req: Request, res: Response) => {
    const input = parseOpenCodePermissionsSaveInput(req.body);
    res.json(createApiSuccessResponse(await opencodeSettingsPermissionsService.save(input)));
  }),
);

router.put(
  '/opencode/settings-permissions/saved',
  asyncHandler(async (req: Request, res: Response) => {
    const input = parseOpenCodeSavedApprovalChangeInput(req.body);
    res.json(createApiSuccessResponse(await opencodeSettingsPermissionsService.changeSaved(input)));
  }),
);

router.get(
  '/pi/settings-permissions',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readAuthenticatedUserId(req);
    const rules = await piApprovalStore.listRules(userId);
    res.json(createApiSuccessResponse({ rules }));
  }),
);

router.post(
  '/pi/settings-permissions',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readAuthenticatedUserId(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rule = typeof body.rule === 'string' ? body.rule.trim() : '';
    if (!rule) {
      throw new AppError('Permission rule is required.', { code: 'INVALID_RULE', statusCode: 400 });
    }
    const rules = await piApprovalStore.addRule(userId, rule);
    res.json(createApiSuccessResponse({ rules }));
  }),
);

router.delete(
  '/pi/settings-permissions',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readAuthenticatedUserId(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawRule = typeof body.rule === 'string' ? body.rule : (typeof req.query.rule === 'string' ? req.query.rule : '');
    const rule = rawRule.trim();
    if (!rule) {
      throw new AppError('Permission rule is required.', { code: 'INVALID_RULE', statusCode: 400 });
    }
    const rules = await piApprovalStore.removeRule(userId, rule);
    res.json(createApiSuccessResponse({ rules }));
  }),
);

/** Non-upstream provider endpoints mounted by `provider.routes.ts` to keep upstream route diffs minimal. */
export const providerExtensionRoutes = router;
