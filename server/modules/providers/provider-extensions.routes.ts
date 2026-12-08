import express, { type Request, type Response } from 'express';

import { readOpenCodeSessionAgent } from '@/modules/providers/list/opencode/opencode-agent.provider.js';
import {
  opencodeSettingsPermissionsService,
  parseOpenCodePermissionsSaveInput,
  parseOpenCodeSavedApprovalChangeInput,
} from '@/modules/providers/services/opencode-settings-permissions.service.js';
import { providerSubscriptionUsageService } from '@/modules/providers/services/provider-subscription-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

const router = express.Router();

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
    res.json(createApiSuccessResponse(readOpenCodeSessionAgent(parseSessionId(req.params.sessionId))));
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

/** Non-upstream provider endpoints mounted by `provider.routes.ts` to keep upstream route diffs minimal. */
export const providerExtensionRoutes = router;
