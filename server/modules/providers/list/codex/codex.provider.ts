import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { codexRolloutPaths } from '@/shared/index.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { relocateCodexRozThread } from '@/modules/providers/list/codex/codex-roz.provider.js';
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

/** The provider registry wires Codex history, execution, usage and Roz integrations through this adapter. */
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
  readonly roz = {
    // Roz calls this synchronously inside a transaction. Check presence, not
    // contents; an unknown/unindexed path must not force a new conversation.
    isNativeHistoryAvailable: (id: string): boolean => {
      const row = sessionsDb.getSessionByProviderSessionId(id, 'codex');
      if (row?.provider !== 'codex' || !row.jsonl_path) return true;
      try {
        const candidates = codexRolloutPaths(row.jsonl_path);
        if (candidates.some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) return true;
        // Confirm both absences in one directory snapshot, as during pruning.
        const entries = fs.readdirSync(path.dirname(row.jsonl_path));
        return candidates.some(file => entries.includes(path.basename(file)));
      } catch {
        return true;
      }
    },
    relocateThread: ({ thread, directory }: { thread: string; directory: string }) =>
      relocateCodexRozThread(thread, directory),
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
