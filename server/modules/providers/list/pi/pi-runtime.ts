import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sessionExtensionsDb, sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, ProviderRuntimeContext } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage } from '@/shared/utils.js';

import { bindPiAssistantTurn, type PiAssistantTurnBinding } from './pi-assistant.provider.js';
import {
  PI_CHAT_BASE_FLAGS,
  PI_ISOLATED_FLAGS,
  piSessionArgs,
  preparePiAgent,
  writePiTempFile,
} from './pi-environment.js';
import { formatPiModelArgs, PI_DEFAULT_MODEL } from './pi-models.provider.js';
import { PiRpc } from './pi-rpc.js';
import { PiTurn } from './pi-turn.js';

const PLAN_MODE_SYSTEM_PROMPT = [
  'You are operating in read-only Plan Mode.',
  'Inspect the codebase with read-only tools only (`read`, `grep`, `find`, `ls`).',
  'Do not attempt to run shell commands or modify files; instead present a clear, actionable implementation plan for the user to approve.',
].join(' ');

const active = new Map<string, PiTurn>();
const sessionApprovedTools = new Map<string, Set<string>>();

const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

function getSessionApprovedTools(sessionId: string): Set<string> {
  let allowed = sessionApprovedTools.get(sessionId);
  if (!allowed) {
    allowed = new Set<string>();
    sessionApprovedTools.set(sessionId, allowed);
  }
  return allowed;
}

function resolveExtensionPath(): string {
  const compiled = fileURLToPath(new URL('pi-extension.js', import.meta.url));
  return existsSync(compiled) ? compiled : fileURLToPath(new URL('pi-extension.ts', import.meta.url));
}

async function startRpc(
  turn: PiTurn,
  options: AnyRecord,
  native: string | null,
  agent: Awaited<ReturnType<typeof preparePiAgent>>,
  binding: PiAssistantTurnBinding,
) {
  const scope = {
    ready: turn.ready,
    mode: options.permissionMode,
    tools: binding.tools,
    sessionAllowed: Array.from(getSessionApprovedTools(turn.sessionId)),
    endpoint: binding.endpoint,
    token: binding.token,
  };
  const scopeFile = await writePiTempFile(agent.directory, 'turn-scope.json', JSON.stringify(scope));

  const appendedPrompts = [
    binding.systemPrompt,
    options.permissionMode === 'plan' ? PLAN_MODE_SYSTEM_PROMPT : undefined,
  ].filter((text): text is string => Boolean(text));
  const systemPromptArgs = appendedPrompts.length > 0
    ? ['--append-system-prompt', await writePiTempFile(agent.directory, 'system-prompt.md', appendedPrompts.join('\n\n'))]
    : [];

  const baseFlags = binding.isAssistant ? PI_ISOLATED_FLAGS : PI_CHAT_BASE_FLAGS;
  const args = [
    ...baseFlags,
    '--agent-dir', agent.directory,
    ...await piSessionArgs(turn.sessionId, native),
    '-e', resolveExtensionPath(),
    ...formatPiModelArgs(options.model, agent.defaultArgs),
    ...systemPromptArgs,
    ...(binding.endpoint ? ['-e', 'builtin:mcp'] : ['--no-mcp']),
    '--tools', ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', ...binding.tools].join(','),
  ];
  turn.cancelled.signal.throwIfAborted();
  const rpc = new PiRpc(
    args,
    options.projectPath,
    { ...process.env, CLOUDCLI_PI_TURN_FILE: scopeFile },
    (event) => turn.event(event),
  );
  turn.rpc = rpc;
  return rpc;
}

async function verifyBinding(
  turn: PiTurn,
  rpc: PiRpc,
  native: string | null,
  model: string | undefined,
  context: ProviderRuntimeContext,
) {
  const state = await rpc.request('get_state');
  if (!turn.installed || typeof state.sessionId !== 'string' || !state.sessionId || (native && state.sessionId !== native)) {
    throw new Error('Pi session or permission extension did not initialize.');
  }
  const check = await rpc.request('prompt', { message: '/cloudcli-check-tools' });
  if (!turn.toolsReady || check.disposition !== 'handled') {
    throw new Error('Pi did not load the tools for this submission.');
  }
  if (!state.model?.provider || !state.model.id) {
    throw new Error('Pi has no configured model.');
  }
  const selected = `${state.model.provider}/${state.model.id}`;
  if (model && model !== PI_DEFAULT_MODEL && selected !== model) {
    throw new Error('Pi did not load the selected model.');
  }
  turn.writer.setSessionId!(state.sessionId);
  if (context.resolveProviderSessionId(turn.sessionId) !== state.sessionId) {
    throw new Error('Could not bind the native Pi session.');
  }
  turn.transcript.model = selected;
}

async function execute(
  turn: PiTurn,
  command: string,
  options: AnyRecord,
  context: ProviderRuntimeContext,
) {
  const binding = await bindPiAssistantTurn(options.projectPath, turn.sessionId, command);
  const agent = await preparePiAgent();
  try {
    const native = context.resolveProviderSessionId(turn.sessionId);
    const rpc = await startRpc(turn, options, native, agent, binding);
    await verifyBinding(turn, rpc, native, options.model, context);
    turn.cancelled.signal.throwIfAborted();
    turn.transcript.user(binding.request, [], []);
    // Chat messages must not dispatch Pi slash commands or shell shortcuts while isolated.
    const message = /^[!/]/.test(binding.userPrompt.trimStart())
      ? `User request:\n${binding.userPrompt}`
      : binding.userPrompt;
    const accepted = await rpc.request('prompt', { message });
    if (accepted.disposition !== 'started') {
      throw new Error(`Pi did not start this turn (${accepted.disposition}).`);
    }
    await turn.wait(rpc.signal);
    if (!turn.cancelled.signal.aborted && !rpc.signal.aborted) {
      try {
        const stats = await rpc.request('get_session_stats', {}, 5_000);
        turn.publishUsage(stats, sessionExtensionsDb.saveUsage);
      } catch {
        // Usage reporting is best-effort and must not fail a completed turn.
      }
    }
  } finally {
    await turn.rpc?.close();
    await agent.cleanup();
  }
}

/** Provider registry runtime: each submission owns a subprocess, permission requests, and an exact native binding. Used by `list/pi/pi.provider.ts`. */
export const piRuntime: IProviderRuntime = {
  permissions: {
    listPending: (session) => active.get(session)?.permissions.list() ?? [],
    resolve: (id, decision) => active.get(decision.sessionId ?? '')?.decide(id, decision),
  },
  async abort(session) {
    const turn = active.get(session);
    if (!turn) return false;
    turn.cancelled.abort();
    if (turn.rpc) {
      if (!turn.rpc.signal.aborted) turn.rpc.send({ type: 'abort' });
      await turn.rpc.close();
    }
    await turn.waitForClose();
    return true;
  },
  async run(command, options, writer, context) {
    const session = options.sessionId;
    if (!session || !writer.setSessionId || !options.projectPath) {
      throw new Error('Pi requires a bound Chat session.');
    }
    if (active.has(session)) {
      throw new Error('This Pi session is already running.');
    }
    if (options.images?.length || options.files?.length) {
      throw new Error('Pi attachments are not supported.');
    }
    const turn = new PiTurn(session, writer, undefined, getSessionApprovedTools(session));
    active.set(session, turn);
    let exitCode = 1;
    try {
      const model = options.model || await context.resolveResumeModel(session);
      const permissionMode = options.permissionMode ?? sessionsDb.getPermissionMode(session) ?? 'default';
      await execute(turn, command, { ...options, model, permissionMode }, context);
      // This completes the submission; only the Personal Agent reporting tools change the task outcome.
      exitCode = 0;
      if (!turn.cancelled.signal.aborted) {
        reportRunStopped({
          userId: writer.userId ?? null,
          provider: 'pi',
          sessionId: session,
          sessionName: options.sessionSummary,
          stopReason: 'completed',
        });
      }
    } catch (error) {
      if (!turn.cancelled.signal.aborted) {
        const failure = errorMessage(error);
        writer.send(createNormalizedMessage({ provider: 'pi', sessionId: session, kind: 'error', content: failure }));
        reportRunFailed({
          userId: writer.userId ?? null,
          provider: 'pi',
          sessionId: session,
          sessionName: options.sessionSummary,
          error: failure,
        });
        throw error;
      }
    } finally {
      active.delete(session);
      turn.finish();
      if (!turn.cancelled.signal.aborted) {
        writer.send(createCompleteMessage({ provider: 'pi', sessionId: session, exitCode }));
      }
    }
  },
};
