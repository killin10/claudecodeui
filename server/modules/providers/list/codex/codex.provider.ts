import { execFile } from 'node:child_process';

import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { relocateCodexAssistantThread } from '@/modules/providers/list/codex/codex-assistant.provider.js';
import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { CodexForkProvider } from '@/modules/providers/list/codex/codex-fork.provider.js';
import { CodexProviderModels } from '@/modules/providers/list/codex/codex-models.provider.js';
import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexMcpProvider } from '@/modules/providers/list/codex/codex-mcp.provider.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { CodexSkillsProvider } from '@/modules/providers/list/codex/codex-skills.provider.js';
import { listBusyCodexCliSessions } from '@/modules/providers/list/codex/codex-cli-liveness.provider.js';
import { getCodexSessionTokenUsage } from '@/modules/providers/list/codex/codex-window.provider.js';
import type {
  IProviderAuth,
  IProviderFork,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';

export class CodexProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = codexRuntime;
  readonly models: IProviderModels = new CodexProviderModels();
  readonly mcp = new CodexMcpProvider();
  readonly auth: IProviderAuth = new CodexProviderAuth();
  readonly skills: IProviderSkills = new CodexSkillsProvider();
  readonly sessions: IProviderSessions = new CodexSessionsProvider();
  readonly fork: IProviderFork = new CodexForkProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new CodexSessionSynchronizer();
  readonly usage = {
    getSessionTokenUsage: getCodexSessionTokenUsage,
  };
  readonly assistant = {
    relocateThread: ({ thread, directory }: { thread: string; directory: string }) =>
      relocateCodexAssistantThread(thread, directory),
  };
  readonly externalCliLiveness = {
    label: 'Codex',
    listBusySessions: listBusyCodexCliSessions,
  };

  generateDraft({ prompt, cwd, model }: { prompt: string; cwd: string; model: string }): Promise<string> {
    const cli = resolveCodexCli();
    if (!cli) return Promise.reject(new Error('Codex CLI is unavailable.'));
    return new Promise((resolve, reject) => {
      const args = [...cli.commandArgs, 'exec', '--ephemeral', '--sandbox', 'read-only', '--model', model, '-'];
      const child = execFile(cli.command, args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.split(/\r?\n/).reverse().find(line => /^(?:ERROR:|error:|Not inside a trusted directory)/i.test(line));
          reject(new Error(detail?.slice(0, 600) || `Codex generation failed (${error.signal ?? error.code}).`));
          return;
        }
        resolve(stdout.trim());
      });
      child.stdin?.on('error', reject);
      child.stdin?.end(prompt);
    });
  }

  constructor() {
    super('codex');
  }
}
