import {
  assistantSession,
  assistantWorkspace,
  findActiveAssistantContext,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  registerAssistantProviderHooks,
  registerRuntimeRunInterceptor,
} from '@/modules/providers/index.js';
import { AppError, dispatchIdentity } from '@/shared/index.js';
import type {
  ActiveAssistantRunContext,
  AgentExecution,
  ProviderRuntimeWriter,
  RuntimeRunInterceptor,
} from '@/shared/index.js';

type AssistantChatRunner = (
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (writer: ProviderRuntimeWriter, execution: AgentExecution) => Promise<unknown>,
) => Promise<unknown>;

/**
 * Loopback HTTP path mounted by Personal Agent for assistant MCP tool calls.
 * Consumed by `agent-report.ts`, `fork-bootstrap.ts`, and `getAssistantMcpEndpointUrl`.
 */
export const ASSISTANT_MCP_ENDPOINT_PATH = '/api/personal-agent-mcp';

/**
 * Returns the loopback URL for the Personal Agent MCP endpoint.
 * Registered into Providers via `registerPersonalAgentRuntime` and `ensurePersonalAgentRuntimeDefaults`.
 */
export function getAssistantMcpEndpointUrl(): string {
  return 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + ASSISTANT_MCP_ENDPOINT_PATH;
}

/**
 * Authorizes and resolves the active assistant run for `(directory, session)` using
 * the current `dispatchIdentity` AsyncLocalStorage context. Throws HTTP 403
 * `ASSISTANT_SESSION_LOCKED` if an assistant-managed workspace/session is invoked
 * outside an active dispatched run.
 * AGY/Pi request turn-scoped credentials and the full structured input; other hosts
 * retain the background reporting token used by detached clients.
 * Consumed by `personal-agent/index.ts` and `ensurePersonalAgentRuntimeDefaults`.
 */
export function resolvePersonalAgentActiveContext(
  directory: string,
  session: string | null,
  turnScoped = false,
): ActiveAssistantRunContext | null {
  if (!assistantWorkspace(directory) && !assistantSession(session)) return null;
  const context = findActiveAssistantContext(directory, session, dispatchIdentity.getStore() ?? '', turnScoped);
  if (!context) {
    throw new AppError('Open this conversation from Assistant.', {
      statusCode: 403,
      code: 'ASSISTANT_SESSION_LOCKED',
    });
  }
  return context;
}

/**
 * Builds the `RuntimeRunInterceptor` that intercepts runs targeting an assistant-bound
 * session or workspace and routes them through Personal Agent's `runAssistantChat`.
 * Returns `null` when the run does not belong to an assistant session or workspace.
 * Consumed by `registerPersonalAgentRuntimeInterceptor` and unit tests.
 */
export function createAssistantRuntimeInterceptor(runChat: AssistantChatRunner): RuntimeRunInterceptor {
  return (provider, command, options, writer, createRuntimeContext) => {
    if (
      !assistantSession(options.sessionId) &&
      !assistantWorkspace(options.projectPath) &&
      !assistantWorkspace(options.cwd)
    ) {
      return null;
    }
    const session = options.sessionId && sessionsDb.getSessionById(options.sessionId);
    if (!session || !assistantSession(session.session_id) || session.provider !== provider.id) {
      return Promise.reject(new Error('Assistant session not found.'));
    }
    return runChat(session.session_id, Number(writer.userId), command, writer, (output, selection) => {
      if (provider.id !== selection.provider) throw new Error('Assistant executor changed.');
      const model = selection.model || session.model;
      const scoped = {
        ...options,
        cwd: session.project_path,
        projectPath: session.project_path,
        model,
        effort: selection.effort || 'default',
        permissionMode: selection.permissionMode,
        permissionModeExplicit: true,
      };
      return provider.runtime.run(command, scoped, output, {
        ...createRuntimeContext(provider, scoped),
        resolveResumeModel: async () => model || undefined,
      });
    });
  };
}

let unregisterActiveInterceptor: (() => void) | null = null;
let defaultsRegistered = false;

/**
 * Installs (or idempotently replaces) Personal Agent's runtime run interceptor on
 * `providerRuntimeService`. Returns an unregister callback.
 * Consumed by `personal-agent/index.ts` and `ensurePersonalAgentRuntimeDefaults`.
 */
export function registerPersonalAgentRuntimeInterceptor(runChat: AssistantChatRunner): () => void {
  unregisterActiveInterceptor?.();
  const unregister = registerRuntimeRunInterceptor(createAssistantRuntimeInterceptor(runChat));
  unregisterActiveInterceptor = unregister;
  return () => {
    unregister();
    if (unregisterActiveInterceptor === unregister) {
      unregisterActiveInterceptor = null;
    }
  };
}

/**
 * Automatically wires Personal Agent's runtime interceptor and active-context / MCP URL
 * provider hooks once when `personal-agent` initializes so unit tests importing
 * `agent-session.ts` directly work without manual server bootstrap.
 * Consumed by `agent-session.ts`.
 */
export function ensurePersonalAgentRuntimeDefaults(runChat: AssistantChatRunner): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;
  registerPersonalAgentRuntimeInterceptor(runChat);
  registerAssistantProviderHooks(
    {
      getMcpEndpointUrl: getAssistantMcpEndpointUrl,
      resolveActiveContext: resolvePersonalAgentActiveContext,
    },
    { merge: true },
  );
}
