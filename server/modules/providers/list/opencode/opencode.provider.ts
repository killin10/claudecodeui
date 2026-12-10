import { relocateOpenCodeAssistantThread } from '@/modules/providers/list/opencode/assistant-host.provider.js';
import { OpenCodeForkProvider } from '@/modules/providers/list/opencode/opencode-fork.provider.js';
import { OpenCodeProviderAuth } from '@/modules/providers/list/opencode/opencode-auth.provider.js';
import { parseOpenCodeModel } from '@/modules/providers/list/opencode/opencode-config.js';
import { openOpenCodeDbReadonly } from '@/modules/providers/list/opencode/opencode-db.provider.js';
import { openCodeModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { opencodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { readOpenCodeSearchMessages } from '@/modules/providers/list/opencode/opencode-search.provider.js';
import {
  acquireSharedOpenCodeServer,
  maintainOpenCodeBackgroundHost,
} from '@/modules/providers/list/opencode/opencode-server.provider.js';
import { OpenCodeMcpProvider } from '@/modules/providers/list/opencode/opencode-mcp.provider.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';
import {
  cancelAssistantAutomations,
  openCodeHistoryExists,
  OpenCodeSessionsProvider,
} from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { OpenCodeSkillsProvider } from '@/modules/providers/list/opencode/opencode-skills.provider.js';
import { listBusyOpenCodeCliSessions } from '@/modules/providers/list/opencode/opencode-cli-liveness.provider.js';
import { readOpenCodeHistoryUsage } from '@/modules/providers/list/opencode/opencode-usage.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';
import type { ProviderTokenUsageLookupArgs, ProviderTokenUsageResult } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export class OpenCodeProvider extends AbstractProvider {
  readonly fork = new OpenCodeForkProvider();
  readonly runtime: IProviderRuntime = opencodeRuntime;
  readonly models: IProviderModels = openCodeModels;
  readonly mcp = new OpenCodeMcpProvider();
  readonly auth: IProviderAuth = new OpenCodeProviderAuth(openCodeModels);
  readonly skills: IProviderSkills = new OpenCodeSkillsProvider();
  readonly sessions: IProviderSessions = new OpenCodeSessionsProvider((session, { isAborted }) => (
    session.provider_session_id
      ? readOpenCodeSearchMessages(session.provider_session_id, isAborted)
      : Promise.resolve([])
  ));
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new OpenCodeSessionSynchronizer();
  readonly usage = {
    async getSessionTokenUsage({
      session,
      providerSessionId,
      getOpenCodeDatabasePath,
      fileExists,
    }: ProviderTokenUsageLookupArgs): Promise<ProviderTokenUsageResult> {
      const databasePath = getOpenCodeDatabasePath();
      if (!fileExists(databasePath)) {
        throw new AppError('OpenCode database was not found.', {
          code: 'OPENCODE_DATABASE_NOT_FOUND',
          statusCode: 404,
        });
      }
      const database = openOpenCodeDbReadonly(databasePath);
      if (!database) {
        throw new AppError('OpenCode session was not found.', { code: 'OPENCODE_SESSION_NOT_FOUND', statusCode: 404 });
      }
      try {
        const usage = await readOpenCodeHistoryUsage(database, providerSessionId, session.session_id);
        if (!usage) {
          throw new AppError('OpenCode session was not found.', { code: 'OPENCODE_SESSION_NOT_FOUND', statusCode: 404 });
        }
        return usage;
      } finally {
        database.close();
      }
    },
  };
  readonly assistant = {
    isNativeHistoryAvailable: openCodeHistoryExists,
    relocateThread: ({ thread, directory }: { thread: string; directory: string }) =>
      relocateOpenCodeAssistantThread(thread, directory),
    maintainBackgroundHost: maintainOpenCodeBackgroundHost,
    cancelAutomations: cancelAssistantAutomations,
  };
  readonly externalCliLiveness = {
    label: 'OpenCode',
    listBusySessions: listBusyOpenCodeCliSessions,
  };

  async generateDraft({ prompt, cwd, model }: { prompt: string; cwd: string; model: string }): Promise<string> {
    const reference = parseOpenCodeModel(model);
    const signal = AbortSignal.timeout(120_000);
    const { client, server } = await acquireSharedOpenCodeServer(signal);
    try {
      // Project-configured models are resolved by the session API. Use an empty
      // temporary session so a draft never reads or appends to the chat history.
      const session = await client.session.create({
        model: reference,
        location: { directory: cwd },
        metadata: { cloudcliCommitDraft: true },
      }, { signal });
      try {
        const reply = await client.session.generate({ sessionID: session.id, prompt }, { signal });
        // OpenCode sometimes wraps plain-text drafts in its SEARCH/REPLACE edit protocol.
        return reply.text
          .replace(/<{7} SEARCH[\s\S]*?^={7}[ \t]*$([\s\S]*?)>{7} REPLACE/gm, '$1')
          .replace(/<{7} SEARCH([\s\S]*?)>{7} REPLACE/g, '$1');
      } finally {
        await client.session.remove({ sessionID: session.id }, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      }
    } finally {
      server.close();
    }
  }

  constructor() {
    super('opencode');
  }
}
