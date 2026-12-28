import type { Dirent } from 'node:fs';

import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk';

import type { IProvider } from './interfaces.js';
import type {
  AnyRecord,
  LLMProvider,
  McpScope,
  McpTransport,
  NormalizedMessage,
  ProviderMcpServer,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from './types.js';

//----------------- ACP TURN CONTEXT ------------
/**
 * Per-dispatch data supplied by a trusted provider adapter for ACP turns:
 * session-scoped MCP servers, model-only prompt prefix blocks, and the
 * user-visible request text to persist.
 *
 * Used by the Providers ACP runtime and Roz turn dispatchers.
 */
export type AcpTurnBinding = {
  /** A verified Roz task or review stays unattended even if transport options omit the flag. */
  unattended?: boolean;
  /** Set false for single-turn transports. ACP then skips idle reuse and closes the client after the prompt. */
  keepAlive?: boolean;
  /** Reserve the runtime's single idle slot outside the ordinary LRU. Ignored for unattended turns. */
  pinned?: boolean;
  /** Override the idle lifetime in milliseconds for this interactive session only. */
  idleMs?: number;
  mcpServers: McpServer[];
  promptPrefix: ContentBlock[];
  request: string;
  trustedTools?: readonly string[];
  /** Verify a tool-only delivery against the current Roz turn, not the model's tool titles. */
  readReport?: () => { reported: boolean; progress: number };
};

// ---------------------------
//----------------- PROVIDER INVOCATION TYPES ------------
/**
 * Native provider invocations shown in the composer; names include the leading
 * slash, and `path` is populated only for skill entries.
 *
 * Used by the Providers skills/invocations adapters and shared provider
 * interfaces (`IProviderSkills.listInvocations`).
 */
export type ProviderInvocation = {
  name: string;
  description: string;
  kind: 'skill' | 'command';
  path?: string;
};

// ---------------------------
//----------------- AGGREGATED MCP SETTINGS TYPES ------------
/**
 * Provider-native MCP config fields beyond the common command/args/env and
 * url/headers set. A provider's adapter only persists the fields it lists in
 * `ProviderMcpCapabilities.fields`; the others are dropped on write.
 *
 * Used by the Providers MCP adapters and capabilities service.
 */
export type McpProviderField = 'cwd' | 'envVars' | 'bearerTokenEnvVar' | 'envHttpHeaders';

/**
 * What one provider's MCP config format can hold. The single source of truth
 * for scope/transport validation in the MCP adapters and for the settings UI,
 * which reads it from the capabilities endpoint instead of keeping its own table.
 *
 * Used by the Providers MCP adapters and `ProviderCapabilities`.
 */
export type ProviderMcpCapabilities = {
  scopes: McpScope[];
  transports: McpTransport[];
  fields: McpProviderField[];
};

/**
 * The provider-independent part of an MCP server entry: everything except who
 * stores it, where it was read from, and under which name and scope. Fan-out
 * writes carry one of these and each adapter maps it to its own format.
 *
 * Used by the Providers MCP aggregation service and routes.
 */
export type McpServerDefinition = Omit<ProviderMcpServer, 'provider' | 'name' | 'scope' | 'sourcePath' | 'enabled'>;

/**
 * Whether one provider has its own copy of an aggregated MCP server.
 * `unsupported` means the provider cannot hold it at all (the scope is not
 * one its config format has), as opposed to `absent`, which it could but does not.
 *
 * Used by the Providers MCP aggregation service.
 */
export type McpProviderPresence = 'present' | 'absent' | 'unsupported';

/**
 * One MCP server as the settings UI sees it: the copies every provider keeps
 * under the same name, scope and workspace, merged into one row.
 *
 * `definition` comes from the first provider (in registry order) that has a
 * copy. `differs` on a provider marks a copy whose common fields disagree with
 * that definition, which happens when a copy was edited through one CLI only;
 * `hasDrift` is true when any copy differs. `managed` entries are written by a
 * CloudCLI feature (the Browser tab) rather than the user and are shown read-only.
 *
 * Used by the Providers MCP aggregation service and routes.
 */
export type AggregatedMcpServer = {
  name: string;
  scope: McpScope;
  workspacePath?: string;
  definition: McpServerDefinition;
  providers: Record<LLMProvider, { presence: McpProviderPresence; differs: boolean; enabled?: boolean }>;
  hasDrift: boolean;
  managed: boolean;
};

/**
 * Desired state for one MCP server across providers: `providers` lists every
 * provider that should hold a copy after the write, so providers not listed
 * lose theirs. `previousName` is the name the entry had before a rename; that
 * copy is removed from every provider once the new one is written.
 *
 * Used by the Providers MCP routes and fan-out write service.
 */
export type SaveMcpServerToProvidersInput = McpServerDefinition & {
  name: string;
  scope: McpScope;
  workspacePath?: string;
  providers: LLMProvider[];
  /** When Pi is listed, retain its definition even if this switch is off. */
  piEnabled?: boolean;
  previousName?: string;
};

/**
 * Outcome of a fan-out MCP write for one provider. `error` is set when that
 * provider's adapter rejected the write; the other providers are still updated.
 *
 * Used by the Providers MCP fan-out write service and routes.
 */
export type McpProviderWriteResult = {
  provider: LLMProvider;
  action: 'saved' | 'removed' | 'unchanged';
  error?: string;
};

// ---------------------------
//----------------- SESSION CONTROL SUBMISSION CONTRACT ------------
/**
 * A durable CLI/API submission. Its ID is stable across queueing and execution;
 * terminal states are never replayed automatically.
 *
 * Used by Database, Session Control, and Roz modules.
 */
export type SessionSubmission = {
  submissionId: string;
  sessionId: string;
  userId: number;
  content: string;
  options: Record<string, unknown>;
  state: 'queued' | 'running' | 'waiting-for-input' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  result: NormalizedMessage[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

// ---------------------------
//----------------- SUBSCRIPTION USAGE HTTP CONTRACT ------------
/**
 * The Providers module's plan-quota readers and the Token Usage modal share
 * this transport contract.
 */
export type {
  SubscriptionUsage,
  SubscriptionUsagePeriod,
  SubscriptionUsageProvider,
  SubscriptionUsageReport,
  SubscriptionUsageWindow,
} from '../../shared/subscription-usage.js';

// ---------------------------
//----------------- ROZ CONTRACT ------------
/**
 * Roz services and database repositories share these domain and
 * persistence contracts.
 */
export type {
  RozArtifact,
  RozDetail,
  RozExecution,
  RozMessage,
  RozOutputFile,
  RozRun,
  RozRunStats,
  RozSettings,
  RozStatus,
  RozTask,
  RozWorktree,
  RozTaskEvent,
  RozTaskSessionContext,
  RozArchivedMainTurn,
  RozArchivedMainPage,
  RozTriggerKind,
  RozTriggerSummary,
} from '../../shared/roz.js';

/**
 * Owner-scoped projection shared by Database and Roz to verify the source of a task turn.
 * Never forward this internal binding to a provider as memory metadata.
 */
export type RozMemoryTask = Pick<import('../../shared/roz.js').RozTask, 'id' | 'cwd' | 'worktree' | 'status' | 'deletion'>;

/**
 * Persisted workspace relocation row in `roz_profiles`, shared between
 * Database and Roz modules.
 */
export type RozWorkspaceRow = {
  owner: number;
  directory: string;
  target: string;
  error: string;
  revision: number;
  saved: number;
  renames: string;
  identity: string;
};

// ---------------------------
//----------------- PROVIDER CAPABILITIES & POLYMORPHIC HOOKS ------------
/**
 * Declarative model-catalog policy flags exposed via `GET /api/providers/capabilities`.
 *
 * Consumed by Providers capabilities service, Session Control model validation,
 * and frontend pickers so clients and services never branch on provider ids.
 */
export type ProviderCatalogPolicyCapabilities = {
  /** Merge saved custom rows with native options, retaining native effort variants. */
  usesNativeOptions?: boolean;
  /** Restrict custom rows to aliases of native catalog models and expose `NATIVE_MODEL_LIBRARY`. */
  nativeAliasOnly?: boolean;
  /** Allow empty/null model selections that delegate to the provider CLI's configured default. */
  allowsCliDefault?: boolean;
  /** Model catalog and active defaults vary per workspace directory (`workspacePath`). */
  projectScopedCatalog?: boolean;
};

/**
 * Static, backend-owned description of what one provider integration supports.
 *
 * The frontend renders its composer UI (permission mode picker, image upload,
 * abort button, ...) purely from this shape, keeping client code free of
 * per-provider conditionals. Used by `provider-capabilities.service.ts` and
 * cross-module capability checks.
 */
export type ProviderCapabilities = {
  provider: LLMProvider;
  /** Permission modes the provider runtime understands, in cycle order. */
  permissionModes: string[];
  defaultPermissionMode: string;
  /** Whether image attachments can be included in a chat.send. */
  supportsImages: boolean;
  /** Whether general file attachments can be included in a chat.send. */
  supportsFiles: boolean;
  /** Whether an in-flight run can be cancelled via chat.abort. */
  supportsAbort: boolean;
  /** Whether interactive tool permission prompts can reach the UI. */
  supportsPermissionRequests: boolean;
  /** Whether the token-usage endpoint has data for this provider. */
  supportsTokenUsage: boolean;
  /** Whether the provider runtime can accept model-level reasoning effort. */
  supportsEffort: boolean;
  /**
   * Reasoning-effort levels the runtime can pass on, weakest first, and so the
   * levels a custom model-library entry may declare. Empty exactly when
   * `supportsEffort` is false.
   */
  effortLevels: string[];
  /**
   * Whether an already-sent message can be replaced, which requires the
   * provider to re-run a conversation truncated at a chosen point.
   */
  supportsMessageEditing: boolean;
  /** Whether a session's transcript can be branched into an independent one. */
  supportsSessionForking: boolean;
  /** An explicit false limits branching to the entire conversation. */
  supportsMessageForking?: boolean;
  /** Whether the provider can answer a question on the side without touching the main turn. */
  supportsSideQuestions: boolean;
  /** Whether a message can be sent into a running turn (`chat.steer`). */
  supportsSteering: boolean;
  /** True only when an ordinary new turn keeps the session's background tasks alive. */
  preservesBackgroundWorkOnNewTurn?: boolean;
  /** What the provider's MCP config format can hold. */
  mcp: ProviderMcpCapabilities;
  /** Whether a session's context can be cleared while keeping earlier history readable. */
  supportsContextClearing: boolean;
  /**
   * True when the provider owns its slash-command catalog natively and CloudCLI
   * should forward slash commands directly instead of loading Claude-style commands.
   */
  usesNativeSlashCommands?: boolean;
  /**
   * True when model reasoning-effort presets come strictly from the provider's
   * native model catalog and cannot be customized per custom model entry.
   */
  nativeEffortLevelsOnly?: boolean;
  /** Declarative model catalog policy flags derived from the provider's `models.catalogPolicy`. */
  catalogPolicy?: ProviderCatalogPolicyCapabilities;
};

/**
 * Minimal session metadata row passed from Providers services into optional
 * `IProviderSessions` and `IProvider.usage` polymorphic hooks.
 */
export type ProviderSessionRecord = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
};

/**
 * One user-visible searchable message returned by `IProviderSessions.searchMessages`.
 *
 * Used by `session-conversations-search.service.ts` and provider search adapters
 * to match query terms and construct highlighted snippets without importing
 * provider-specific transcript parsers into the service layer.
 */
export type ProviderSearchableMessage = {
  id?: string | null;
  role: string;
  text: string;
  timestamp: string | null;
};

/**
 * Trailing chunk of a transcript file returned by `readTextFileTail`.
 *
 * Shared between `provider-token-usage.service.ts` and provider usage adapters
 * so large transcripts can be parsed in O(1) while falling back to a full read
 * only when the tail contains no usage snapshot.
 */
export type ProviderTokenUsageFileTail = {
  content: string;
  /** True when `content` is the whole file, not just its trailing bytes. */
  isComplete: boolean;
};

/**
 * Normalized context-window and cumulative token-usage snapshot returned by
 * `providerTokenUsageService` and optional `IProvider.usage.getSessionTokenUsage` hooks.
 */
export type ProviderTokenUsageResult = {
  used: number;
  total?: number;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown?: {
    input: number;
    output: number;
  };
  cumulative?: {
    used: number;
    inputTokens?: number;
    outputTokens?: number;
    breakdown?: {
      input: number;
      output: number;
    };
  };
  contextUnavailable?: boolean;
  unsupported?: boolean;
  message?: string;
};

/**
 * Injected session metadata and filesystem/environment helpers passed to
 * `IProvider.usage.getSessionTokenUsage` so unit tests can exercise provider
 * usage calculators with isolated fakes.
 */
export type ProviderTokenUsageLookupArgs = {
  session: ProviderSessionRecord;
  providerSessionId: string;
  /** Called only after a native store lookup misses; unbound app sessions may not have started yet. */
  onMissingNativeSession: (code: string, message: string) => ProviderTokenUsageResult;
  tailBytes: number;
  getHomeDirectory: () => string;
  getOpenCodeDatabasePath: () => string;
  fileExists: (filePath: string) => boolean;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<ProviderTokenUsageFileTail>;
};

// ---------------------------
//----------------- PROVIDER RUNTIME INTERCEPTOR & ROZ HOOKS ------------
/**
 * Generic interception seam invoked by `providerRuntimeService.run` before
 * dispatching to a provider's native runtime. Returning a Promise short-circuits
 * the default runtime execution; returning `null` lets dispatch continue normally.
 *
 * Used by Providers (`provider-runtime.service.ts`) and Roz
 * (`roz-runtime-interceptor.ts`) so Providers stays decoupled from
 * Roz domain logic.
 */
export type RuntimeRunInterceptor = (
  provider: IProvider,
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
  createRuntimeContext: (provider: IProvider, options: AnyRecord) => ProviderRuntimeContext,
) => Promise<unknown> | null;

/**
 * Active Roz run metadata resolved for a dispatched provider turn.
 *
 * Used by Roz provider adapters (`roz-mcp-bridge.service.ts`,
 * `roz-turn-preflight.ts`, Codex/OpenCode/Pi/Antigravity hosts) and
 * Roz (`roz-runtime-interceptor.ts`).
 */
export type ActiveRozRunContext = {
  /** Derived from the binding or task origin, never from model-supplied arguments. */
  sideChat?: boolean;
  role?: 'executor' | 'reviewer';
  owner: number;
  task: string;
  /** Process-local bearer for the current native MCP submission. Never persist. */
  capability: string;
  /** Executor-only reusable credential for report.cjs, empty when detached reporting is unavailable. */
  reportToken: string;
  /** Effective run snapshot, including acknowledged steering, independent of native prompt placement. */
  reviewEnabled?: boolean;
  context: string | null;
};

/**
 * Localized error and status strings surfaced by provider-side Roz hosts.
 *
 * Used by Providers (`roz-mcp-bridge.service.ts`) and Roz (`roz-i18n.ts`).
 */
export type RozHostStrings = {
  taskServer: string;
  toolsOffline: string;
  taskToolsDenied: string;
  toolFailed: string;
  unknownTool: string;
};

/**
 * In-process JSON-RPC handler for Roz MCP tool calls, avoiding loopback HTTP
 * when the provider host and Roz run in the same Node process.
 *
 * Used by Providers (`roz-mcp-bridge.service.ts`) and Roz (`roz-mcp.ts`).
 */
export type RozMcpJsonRpcHandler = (
  bearerToken: string,
  request: { id?: unknown; method: string; params?: AnyRecord },
) => Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } }>;

/**
 * Provider-side hook contract registered by Roz so provider adapters
 * can resolve active Roz context, verify MCP tools, and fetch instructions
 * without importing Roz or querying Roz tables directly.
 *
 * Used by Providers (`roz-mcp-bridge.service.ts`) and Roz (`index.ts`).
 */
export type RozProviderHooks = {
  handleMcp?: RozMcpJsonRpcHandler;
  getMcpEndpointUrl?: () => string;
  resolveActiveContext?: (
    directory: string,
    session: string | null,
    turnScoped?: boolean,
  ) => ActiveRozRunContext | null;
  instructions?: (task: string, reviewer?: boolean, sideChat?: boolean) => string;
  backgroundReportInstructions?: (session: string, token: string) => Promise<string>;
  strings?: (owner?: number) => RozHostStrings;
  requiredTools?: (task: string, reviewer?: boolean, reviewEnabled?: boolean, sideChat?: boolean) => readonly string[];
};
