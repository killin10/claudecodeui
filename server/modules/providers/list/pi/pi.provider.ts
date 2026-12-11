import type { IProvider } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

import { relocatePiAssistantThread } from './pi-assistant.provider.js';
import { listBusyPiCliSessions } from './pi-cli-liveness.provider.js';
import {
  deletePiSessionData,
  getPiNativeSessionsRootDir,
  PI_ISOLATED_FLAGS,
  piHistoryExists,
  readPiAuthStatus,
  resolvePiAgentConfig,
} from './pi-environment.js';
import { piFork, resolvePiEditAnchor, rewindPiSession } from './pi-fork.provider.js';
import { PiMcpProvider } from './pi-mcp.provider.js';
import { formatPiEffortArgs, formatPiModelArgs, piModels } from './pi-models.provider.js';
import { PiRpc } from './pi-rpc.js';
import { piRuntime } from './pi-runtime.js';
import { appendPiSessionName } from './pi-session-file.js';
import { PiSessionSynchronizer } from './pi-session-synchronizer.provider.js';
import {
  fetchPiSessionHistory,
  getPiSessionTokenUsage,
  searchPiSessionMessages,
} from './pi-sessions.provider.js';
import { PiSkillsProvider } from './pi-skills.provider.js';

/** Runs an ephemeral, tool-less Pi RPC turn to generate a headless draft (e.g. Git commit message). */
async function generatePiDraft(input: { prompt: string; cwd: string; model: string; effort?: string | null; signal?: AbortSignal }): Promise<string> {
  const agent = await resolvePiAgentConfig();
  let text = '';
  let failure: string | undefined;
  const settled = new AbortController();

  const onEvent = (event: AnyRecord) => {
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      text += String(event.assistantMessageEvent.delta ?? '');
    } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
      failure = event.message.stopReason === 'error'
        ? (event.message.errorMessage || 'Pi draft request failed.')
        : undefined;
    } else if (event.type === 'agent_settled') {
      if (event.aborted) failure ??= 'Pi aborted the draft request.';
      settled.abort();
    } else if (event.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(event.method)) {
      rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
    }
  };

  const args = [
    ...PI_ISOLATED_FLAGS,
    '--agent-dir', agent.agentDir,
    '--no-session',
    '--no-mcp',
    '--no-tools',
    ...formatPiModelArgs(input.model, agent.defaultArgs),
    ...formatPiEffortArgs(input.effort),
  ];
  input.signal?.throwIfAborted();
  const rpc = new PiRpc(args, input.cwd, process.env, onEvent);
  const abort = () => { void rpc.close(); };
  input.signal?.addEventListener('abort', abort, { once: true });
  try {
    const accepted = await rpc.request('prompt', { message: input.prompt });
    if (accepted.disposition !== 'started') {
      throw new Error(`Pi did not start draft generation (${accepted.disposition}).`);
    }
    const deadline = AbortSignal.timeout(120_000);
    const signal = AbortSignal.any([settled.signal, rpc.signal, deadline]);
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    deadline.throwIfAborted();
    if (!settled.signal.aborted) rpc.signal.throwIfAborted();
    if (failure) throw new Error(failure);
    return text.trim();
  } finally {
    input.signal?.removeEventListener('abort', abort);
    await rpc.close();
  }
}

/** Official Pi Coding Agent RPC adapter for ordinary Chat, Git drafts, forks, side questions, skills, MCP, and scoped personal-agent runs. Used by `provider.registry.ts`. */
export const piProvider: IProvider = {
  id: 'pi',
  runtime: piRuntime,
  models: piModels,
  fork: piFork,
  generateDraft: generatePiDraft,
  auth: {
    checkInstalled: () => probeCliVersion('pi'),
    async getStatus() {
      const { installed, version } = probeCliVersion('pi');
      if (!installed) {
        return {
          provider: 'pi',
          installed: false,
          installedVersion: null,
          authenticated: false,
          email: null,
          method: null,
          error: 'pi is not installed.',
        };
      }
      const { authenticated, method } = await readPiAuthStatus();
      return {
        provider: 'pi',
        installed,
        installedVersion: version,
        authenticated,
        email: null,
        method,
        ...(!authenticated
          ? {
            error: method === 'oauth'
              ? 'Pi OAuth credentials are not ready. Run pi auth login again.'
              : 'Pi credentials are not configured. Run pi auth login or set a provider API key.',
          }
          : {}),
      };
    },
  },
  usage: {
    getSessionTokenUsage: getPiSessionTokenUsage,
  },
  assistant: {
    isNativeHistoryAvailable: piHistoryExists,
    relocateThread: ({ thread, directory }) => relocatePiAssistantThread(thread, directory),
  },
  sessions: {
    usesTranscriptFileCache: true,
    watchRootDir: getPiNativeSessionsRootDir,
    normalizeMessage: () => [],
    fetchHistory: fetchPiSessionHistory,
    resolveEditAnchor: resolvePiEditAnchor,
    rewindSession: rewindPiSession,
    deleteSessionData: deletePiSessionData,
    async renameSession(session, customName) {
      if (session.jsonl_path) {
        await appendPiSessionName(session.jsonl_path, customName);
      }
    },
    searchMessages: searchPiSessionMessages,
  },
  sessionSynchronizer: new PiSessionSynchronizer(),
  externalCliLiveness: {
    label: 'Pi',
    listBusySessions: listBusyPiCliSessions,
  },
  skills: new PiSkillsProvider(),
  mcp: new PiMcpProvider(),
};
