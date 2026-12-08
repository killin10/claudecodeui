import { setTimeout as delay } from 'node:timers/promises';

import { OpenCodeForkProvider } from '@/modules/providers/list/opencode/opencode-fork.provider.js';
import { OpenCodeProviderAuth } from '@/modules/providers/list/opencode/opencode-auth.provider.js';
import { parseOpenCodeModel } from '@/modules/providers/list/opencode/opencode-config.js';
import { openCodeModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { opencodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { acquireSharedOpenCodeServer } from '@/modules/providers/list/opencode/opencode-server.provider.js';
import { OpenCodeMcpProvider } from '@/modules/providers/list/opencode/opencode-mcp.provider.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';
import {
  cancelAssistantAutomations,
  openCodeHistoryExists,
  OpenCodeSessionsProvider,
} from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { OpenCodeSkillsProvider } from '@/modules/providers/list/opencode/opencode-skills.provider.js';
import { listBusyOpenCodeCliSessions } from '@/modules/providers/list/opencode/opencode-cli-liveness.provider.js';
import { fetchZaiPlanUsage, getOpenCodeAuthFilePath } from '@/modules/providers/list/opencode/zai-plan-usage.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { getOpenCodeDatabasePath } from '@/shared/utils.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';

export class OpenCodeProvider extends AbstractProvider {
  readonly fork = new OpenCodeForkProvider();
  readonly runtime: IProviderRuntime = opencodeRuntime;
  readonly models: IProviderModels = openCodeModels;
  readonly mcp = new OpenCodeMcpProvider();
  readonly auth: IProviderAuth = new OpenCodeProviderAuth(openCodeModels);
  readonly skills: IProviderSkills = new OpenCodeSkillsProvider();
  readonly sessions: IProviderSessions = new OpenCodeSessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new OpenCodeSessionSynchronizer();
  readonly externalCliLiveness = {
    label: 'OpenCode',
    listBusySessions: listBusyOpenCodeCliSessions,
  };
  readonly assistantLifecycle = {
    isNativeHistoryAvailable: (providerSessionId: string) => openCodeHistoryExists(providerSessionId),
    cancelAutomations: (providerSessionId: string) => cancelAssistantAutomations(providerSessionId),
    async relocateThread(thread: string, directory: string): Promise<boolean> {
      const signal = AbortSignal.timeout(15_000);
      const { server, client } = await acquireSharedOpenCodeServer(signal);
      try {
        await client.session.move({ sessionID: thread, directory }, { signal });
        // move acknowledges the inbox item before the native project location is committed.
        while (!signal.aborted) {
          const session = await client.session.get({ sessionID: thread }, { signal });
          if (session.location.directory === directory) return true;
          await delay(150, undefined, { signal });
        }
        return false;
      } finally {
        server.close();
      }
    },
  };
  readonly subscriptionUsage = {
    provider: 'zai' as const,
    fetch: () => {
      const databasePath = getOpenCodeDatabasePath();
      return fetchZaiPlanUsage(databasePath, getOpenCodeAuthFilePath(databasePath));
    },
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
