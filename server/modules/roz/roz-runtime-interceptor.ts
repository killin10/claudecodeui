import {
  rozDb,
  isRozWorktree,
  rozSession,
  rozWorkspace,
  findActiveRozContext,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  registerRozProviderHooks,
  registerRuntimeRunInterceptor,
} from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { managedWorktrees } from '@/modules/worktrees/index.js';
import { AppError, dispatchIdentity } from '@/shared/index.js';
import type {
  ActiveRozRunContext,
  RozExecution,
  ProviderRuntimeWriter,
  RuntimeRunInterceptor,
} from '@/shared/index.js';

import { memorySource, requireReadyWorktree } from './roz-worktree.js';
import { runObservations } from './roz-run-stats.js';
import { rozContext } from './roz-context-store.js';

type RozChatRunner = (
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (writer: ProviderRuntimeWriter, execution: RozExecution) => Promise<unknown>,
  reply?: unknown,
) => Promise<unknown>;

/**
 * Loopback HTTP path for Roz MCP tool calls.
 * Consumed by `roz-report.ts`, `fork-bootstrap.ts`, and `getRozMcpEndpointUrl`.
 */
export const ROZ_MCP_ENDPOINT_PATH = '/api/roz-mcp';

/**
 * Returns the loopback URL for the Roz MCP endpoint.
 * Registered into Providers via `registerRozRuntime` and `ensureRozRuntimeDefaults`.
 */
export function getRozMcpEndpointUrl(): string {
  return 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + ROZ_MCP_ENDPOINT_PATH;
}

/**
 * Authorizes and resolves the active Roz run for `(directory, session)` using
 * the current `dispatchIdentity` AsyncLocalStorage context. Throws HTTP 403
 * `ROZ_SESSION_LOCKED` if a Roz-managed workspace/session is invoked
 * outside an active dispatched run.
 * All hosts receive a run credential. AGY/Pi additionally request full structured input.
 * Consumed by `roz/index.ts` and `ensureRozRuntimeDefaults`.
 */
export function resolveRozActiveContext(
  directory: string,
  session: string | null,
  turnScoped = false,
): ActiveRozRunContext | null {
  if (!rozWorkspace(directory) && !rozSession(session)) return null;
  const context = findActiveRozContext(directory, session, dispatchIdentity.getStore() ?? '', turnScoped);
  if (!context) {
    throw new AppError('Open this conversation from Roz.', {
      statusCode: 403,
      code: 'ROZ_SESSION_LOCKED',
    });
  }
  // Recovered active runs can still contain pre-upgrade serialized context.
  if (context.task && context.context) {
    const input = JSON.parse(context.context);
    const { memoryTask, ...credentials } = context;
    const source = memorySource(memoryTask, input.task, directory);
    return { ...credentials, context: rozContext.refreshTask(context.owner, input, source, context.role) };
  }
  if (context.context && process.env.ROZ_FOLLOWUPS_MODE === 'off') {
    const input = JSON.parse(context.context);
    delete input.workingMemory;
    return { ...context, context: JSON.stringify(input) };
  }
  return context;
}

/**
 * Builds the `RuntimeRunInterceptor` that intercepts runs targeting a Roz-bound
 * session or workspace and routes them through Roz's `runRozChat`.
 * Returns `null` when the run does not belong to a Roz session or workspace.
 * Consumed by `registerRozRuntimeInterceptor` and unit tests.
 */
export function createRozRuntimeInterceptor(runChat: RozChatRunner): RuntimeRunInterceptor {
  return (provider, command, options, writer, createRuntimeContext) => {
    if (
      !rozSession(options.sessionId) &&
      !rozWorkspace(options.projectPath) &&
      !rozWorkspace(options.cwd)
    ) {
      return null;
    }
    const session = options.sessionId && sessionsDb.getSessionById(options.sessionId);
    if (!session || !rozSession(session.session_id) || session.provider !== provider.id) {
      return Promise.reject(new Error('Roz session not found.'));
    }
    const { followupReceipt, rozMessageReply, ...runtimeOptions } = options;
    return runChat(session.session_id, Number(writer.userId), command, writer, async (output, selection) => {
      if (provider.id !== selection.provider) throw new Error('Roz executor changed.');
      const owner = Number(writer.userId);
      const bindingForTurn = () => rozDb.dispatchedTaskBinding(session.session_id, dispatchIdentity.getStore() ?? '', owner);
      const binding = bindingForTurn();
      const task = binding && rozDb.getTask(owner, binding.task);
      if (binding && task?.worktree) {
        const { cwd } = binding;
        if (cwd !== session.project_path || cwd !== options.cwd || cwd !== options.projectPath || cwd !== binding.inputCwd) {
          throw new Error('Worktree 会话目录不匹配。');
        }
        const ready = requireReadyWorktree(task, cwd);
        if (ready.generation !== binding.generation) throw new Error('Worktree 代次已改变。');
        await managedWorktrees.verify(ready);
        const current = rozDb.getTask(owner, task.id);
        if (!current || JSON.stringify(requireReadyWorktree(current, cwd)) !== JSON.stringify(ready)
          || sessionsDb.getSessionById(session.session_id)?.project_path !== cwd
          || JSON.stringify(bindingForTurn()) !== JSON.stringify(binding)) {
          throw new Error('Worktree 任务已改变。');
        }
      } else if (isRozWorktree(session.project_path) || (binding && (!task || binding.generation != null))) {
        throw new Error('无法确认 Worktree 会话归属。');
      }
      const model = selection.model || session.model;
      // The interactive run has committed its user message by this point. Echo
      // only the opaque receipt, not the text, and never forward it to a provider.
      if (typeof followupReceipt === 'string' && /^[a-f0-9]{32}$/.test(followupReceipt)) {
        try {
          broadcastToConnectedClients(JSON.stringify({
            kind: 'roz_followup_accepted', sessionId: session.session_id, receipt: followupReceipt,
          }), Number(writer.userId));
        } catch {
          console.warn('Follow-ups receipt unavailable');
        }
      }
      const scoped = {
        ...runtimeOptions,
        cwd: session.project_path,
        projectPath: session.project_path,
        model,
        effort: selection.effort || 'default',
        permissionMode: selection.permissionMode,
        permissionModeExplicit: true,
      };
      const context = {
        ...createRuntimeContext(provider, scoped),
        resolveResumeModel: async () => model || undefined,
      };
      const submission = dispatchIdentity.getStore();
      if (!binding?.runId || !submission || binding.recovered ||
          (binding.role !== 'executor' && binding.role !== 'reviewer')) {
        return provider.runtime.run(command, scoped, output, context);
      }
      const sample = runObservations.begin({ owner, id: binding.runId, submission }, provider.id, output,
        binding.reviewRound ?? undefined);
      if (!sample) return provider.runtime.run(command, scoped, output, context);
      try {
        return await provider.runtime.run(command, scoped, sample.writer, { ...context, promptTiming: sample.timing });
      } catch (error) {
        sample.timing.incomplete();
        throw error;
      } finally {
        sample.seal();
      }
    }, rozMessageReply);
  };
}

let unregisterActiveInterceptor: (() => void) | null = null;
let defaultsRegistered = false;

/**
 * Installs (or idempotently replaces) Roz's runtime run interceptor on
 * `providerRuntimeService`. Returns an unregister callback.
 * Consumed by `roz/index.ts` and `ensureRozRuntimeDefaults`.
 */
export function registerRozRuntimeInterceptor(runChat: RozChatRunner): () => void {
  unregisterActiveInterceptor?.();
  const unregister = registerRuntimeRunInterceptor(createRozRuntimeInterceptor(runChat));
  unregisterActiveInterceptor = unregister;
  return () => {
    unregister();
    if (unregisterActiveInterceptor === unregister) {
      unregisterActiveInterceptor = null;
    }
  };
}

/**
 * Automatically wires Roz's runtime interceptor and active-context / MCP URL
 * provider hooks once when `roz` initializes so unit tests importing
 * `roz-session.ts` directly work without manual server bootstrap.
 * Consumed by `roz-session.ts`.
 */
export function ensureRozRuntimeDefaults(runChat: RozChatRunner): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;
  registerRozRuntimeInterceptor(runChat);
  registerRozProviderHooks(
    {
      getMcpEndpointUrl: getRozMcpEndpointUrl,
      resolveActiveContext: resolveRozActiveContext,
    },
    { merge: true },
  );
}
