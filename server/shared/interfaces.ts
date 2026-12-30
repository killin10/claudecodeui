import type {
  AnyRecord,
  BackgroundTaskSummary,
  CliVersionProbe,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  McpScope,
  NormalizedMessage,
  ProviderSkill,
  ProviderSkillListOptions,
  ProviderInvocation,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderMcpServer,
  ProviderSearchableMessage,
  ProviderSessionRecord,
  ProviderSkillCreateInput,
  ProviderSkillRemoveInput,
  ProviderRuntimeContext,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
  ProviderTokenUsageLookupArgs,
  ProviderTokenUsageResult,
  SetMcpServerEnabledInput,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
  UpsertProviderMcpServerInput,
  WorkflowAgentActivity,
} from '@/shared/types.js';

//----------------- PROVIDER CONTRACT INTERFACES ------------

/**
 * Live execution contract implemented by each provider SDK/CLI adapter.
 *
 * The provider registry owns this adapter as one facet of `IProvider`; runtime
 * execution context is supplied by the application service at call time.
 */
export interface IProviderRuntime {
  run(
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<unknown>;
  abort(sessionId: string): boolean | Promise<boolean>;
  /** Releases exclusive native processes on archive, deletion or replacement, even between turns. */
  closeSession?(sessionId: string): Promise<void>;
  permissions?: ProviderRuntimePermissionGateway;
  /**
   * Sessions with background tasks still outstanding, whether or not their
   * turn has ended. Only a runtime that keeps its process open past a turn for
   * such work has anything to report; the others leave this undefined and the
   * running-sessions list falls back to chat runs alone.
   */
  listBackgroundWork?(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }>;
  /**
   * Stops one outstanding background task. Resolves false when the session has
   * no live process or that process is not tracking the task — it already
   * settled, or the id was never one of its own. Rejects when the stop does
   * not take, so the caller can report it (`TASK_STOP_FAILED`).
   */
  stopBackgroundTask?(sessionId: string, taskId: string): Promise<boolean>;
  /**
   * Asks a side question on the provider runtime while a session is active.
   *
   * A provider with this method uses its native fork capability; one without it
   * falls back to the history path (the provider runtime service supplies the history
   * and drives the Claude adapter instead). This method never rejects: all outcomes
   * are returned as SideQuestionOutcome (done or error), never thrown.
   */
  askSideQuestion?(
    request: SideQuestionRequest,
    sink: SideQuestionSink,
    context: ProviderRuntimeContext,
  ): Promise<SideQuestionOutcome>;
  /**
   * Delivers a user message into the session's running turn instead of
   * starting a new one: the model reads it at its next tool-call boundary and
   * carries on, with nothing stopped. `options` carries the verified
   * `images`/`files` descriptors and the `messageId` (a UUID) the message is
   * tracked by. Resolves false when the session has no turn that
   * can still take it; the caller then sends it as an ordinary new turn. Only
   * a runtime that keeps its CLI's input open during a turn implements this.
   */
  steer?(sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
}

/**
 * Main provider contract for CLI and SDK integrations.
 *
 * Each concrete provider owns its MCP/auth handlers plus the provider-specific
 * logic for converting native events/history into the app's normalized shape.
 */
export interface IProvider {
  readonly id: LLMProvider;
  readonly runtime: IProviderRuntime;
  readonly models: IProviderModels;
  readonly mcp: IProviderMcp;
  readonly auth: IProviderAuth;
  readonly skills: IProviderSkills;
  readonly sessions: IProviderSessions;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;
  /**
   * Transcript branching. Present only for providers that can materialise a
   * prefix of one conversation as an independent, resumable provider session;
   * its absence is what makes "fork session" unavailable.
   */
  readonly fork?: IProviderFork;
  /**
   * Generates an ephemeral, non-conversational text draft (such as a Git commit
   * message) without mutating any user chat history. Optional; implemented only
   * by providers that support headless draft generation.
   */
  generateDraft?(input: { prompt: string; cwd: string; model: string; effort?: string | null; signal?: AbortSignal }): Promise<string>;
  /**
   * Read-only observer for active turns driven by an external CLI process that
   * CloudCLI does not own. Consumed by `sessionsService.listRunningSessions`.
   */
  readonly externalCliLiveness?: {
    readonly label: string;
    listBusySessions(): Promise<Array<{ providerSessionId: string; startedAt: number }>>;
  };
  /**
   * Optional provider-owned token-usage lookup. Consumed by
   * `providerTokenUsageService`; providers that omit it fall back to the
   * service's built-in handlers (preserving upstream Claude/Cursor behavior).
   */
  readonly usage?: {
    getSessionTokenUsage?(args: ProviderTokenUsageLookupArgs): Promise<ProviderTokenUsageResult>;
  };
  /**
   * Optional Roz lifecycle hooks for workspace relocation, native
   * history checks, background host management, and provider-owned automations.
   * Consumed by `roz-directory.service.ts`.
   */
  readonly roz?: {
    isNativeHistoryAvailable?(providerSessionId: string): boolean;
    relocateThread?(input: { thread: string; directory: string }): Promise<boolean>;
    maintainBackgroundHost?(active: boolean, force?: boolean): void | Promise<void>;
    cancelAutomations?(providerSessionId: string): Promise<void>;
  };
}

// ---------------------------
//----------------- PROVIDER FORK INTERFACE ------------
/**
 * Transcript-branching contract for one provider.
 */
export interface IProviderFork {
  /** False for database-backed providers; file-backed providers require a transcript path. */
  readonly requiresTranscriptFile?: boolean;
  /**
   * Copies a session's transcript, up to and including `upToAnchorId` (the
   * whole conversation when omitted), into a brand-new provider session.
   *
   * Returns the new provider-native id and the path of the artifact it wrote,
   * so the caller can insert the database row before the filesystem watcher
   * notices the file and indexes it as an unrelated session.
   */
  forkSession(input: {
    sessionId: string;
    providerSessionId: string;
    /** Null for a provider whose transcript is stored in a shared database. */
    jsonlPath: string | null;
    /** The session's working directory — how providers scope a session lookup. */
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string | null }>;
}

// ---------------------------
//----------------- PROVIDER MODEL INTERFACE ------------
/**
 * Model catalog contract for one provider.
 *
 * Implementations supply CloudCLI's curated predefined models and can inspect
 * provider-native session state. The Providers service merges these immutable
 * source-controlled definitions with user-created SQLite rows at read time.
 */
/** Policy flags controlling how `providerModelsService` merges native and custom models for a provider. */
export type ProviderModelCatalogPolicy = {
  /** Merge saved custom rows with native options, retaining native effort variants. */
  readonly usesNativeOptions?: boolean;
  /** Restrict custom rows to aliases of native catalog models and expose `NATIVE_MODEL_LIBRARY`. */
  readonly nativeAliasOnly?: boolean;
  /** Allow empty/null model selections that delegate to the provider CLI's configured default. */
  readonly allowsCliDefault?: boolean;
  /** Model catalog and active defaults vary per workspace directory (`workspacePath`). */
  readonly projectScopedCatalog?: boolean;
  /** When deleting a custom row, resolve fallback per session directory and preserve native IDs. */
  readonly directoryScopedFallback?: boolean;
  /** Enrich recorded session selection with provider-native effort when absent. */
  readonly readNativeEffort?: boolean;
};

export interface IProviderModels {
  /** Optional policy customizing catalog merge, alias validation, deletion fallback, and native effort lookup. */
  readonly catalogPolicy?: ProviderModelCatalogPolicy;
  /**
   * Returns this provider's catalog. Native catalogs may depend on the absolute
   * workspace directory; omitted directories use the provider's global context.
   */
  getSupportedModels(workspacePath?: string): Promise<ProviderModelsDefinition>;

  /**
   * Rebuilds a catalog that the adapter lists from outside the source tree,
   * and returns it. Only adapters with such a catalog implement it: Claude and
   * Codex on Amazon Bedrock, and OpenCode project catalogs. The Providers service falls
   * back to `getSupportedModels(workspacePath)` for the rest.
   */
  refreshSupportedModels?(workspacePath?: string): Promise<ProviderModelsDefinition>;
  /** Called after model settings change. Discard cached project snapshots and supersede pending reads. */
  invalidateCatalogs?(): void;

  /**
   * Reads the provider's own model restrictions and returns a filter that
   * leaves out the models they do not allow.
   *
   * `getSupportedModels()` already has them left out. The Providers service
   * applies the filter to the user's custom models, so one that names a
   * restricted model is not offered either. A model the adapter cannot place
   * must be kept. The filter itself is synchronous, so the service can read
   * rows, filter them and write in one step that no other request interrupts.
   * Only adapters whose CLI enforces such restrictions implement it: Claude.
   */
  readModelFilter?(): Promise<(options: ProviderModelOption[]) => ProviderModelOption[]>;

  /**
   * Reads the model the provider itself believes one session is running with.
   *
   * Only consulted for sessions the app has never recorded a model for — a
   * session started directly in the provider CLI, for example. Selecting a
   * model in the app is persisted on the session row instead, so adapters here
   * are read-only and must fall back to the catalog default when the
   * provider-specific lookup finds nothing.
   */
  getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel>;
}

// ---------------------------
//----------------- PROVIDER AUTH INTERFACE ------------
/**
 * Auth contract for one provider.
 *
 * Implementations should return a complete installation/authentication status
 * without throwing for normal "not installed" or "not authenticated" states.
 */
export interface IProviderAuth {
  /**
   * Checks whether the provider is installed and has usable credentials.
   */
  getStatus(): Promise<ProviderAuthStatus>;
  /**
   * Optional workspace-scoped availability probe called only when an explicit
   * `workspacePath` is requested by the client.
   */
  checkProjectAvailability?(status: ProviderAuthStatus, workspacePath: string): Promise<ProviderAuthStatus>;
  /**
   * Runs `--version` on the CLI this provider's chats use: the same check
   * `getStatus()` reports as `installed` and `installedVersion`, without the
   * credential lookup (which can take seconds). The providers module's CLI
   * update service reads versions through it.
   */
  checkInstalled(): CliVersionProbe;
}

// ---------------------------
//----------------- PROVIDER SKILLS INTERFACE ------------
/**
 * Skills contract for one provider.
 *
 * Implementations discover provider-native skill markdown locations and return
 * normalized skill records with the exact command syntax expected by that
 * provider. Each skill is read from a `SKILL.md` file under its skill directory.
 */
export interface IProviderSkills {
  /** Optional native menu entries, independent of filesystem skill management. */
  listInvocations?(options?: ProviderSkillListOptions): Promise<ProviderInvocation[]>;

  /**
   * Lists all skills visible to this provider for the optional workspace.
   */
  listSkills(options?: ProviderSkillListOptions): Promise<ProviderSkill[]>;

  /**
   * Writes one or more global user-scoped skills for this provider.
   *
   * Implementations should install the supplied markdown entries into the
   * provider's writable user skill folder and return the normalized skill
   * records that were written.
   */
  addSkills(input: ProviderSkillCreateInput): Promise<ProviderSkill[]>;

  removeSkill(
    input: ProviderSkillRemoveInput,
  ): Promise<{ removed: boolean; provider: LLMProvider; directoryName: string }>;
}

// ---------------------------
//----------------- PROVIDER MCP INTERFACE ------------
/**
 * MCP contract for one provider.
 *
 * Implementations must map provider-native MCP config formats to shared
 * `ProviderMcpServer` records used by routes and frontend state.
 */
export interface IProviderMcp {
  /** Whether the provider's config format has a place for this scope at all. */
  supportsScope(scope: McpScope): boolean;
  listServers(options?: { workspacePath?: string }): Promise<Record<McpScope, ProviderMcpServer[]>>;
  listServersForScope(scope: McpScope, options?: { workspacePath?: string }): Promise<ProviderMcpServer[]>;
  upsertServer(input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer>;
  /** Only adapters with a non-destructive native switch expose this operation. */
  setServerEnabled?(input: SetMcpServerEnabledInput): Promise<void>;
  removeServer(
    input: { name: string; scope?: McpScope; workspacePath?: string },
  ): Promise<{ removed: boolean; provider: LLMProvider; name: string; scope: McpScope }>;
}

// ---------------------------
//----------------- PROVIDER SESSION INTERFACE ------------
/**
 * Session/history contract for one provider.
 *
 * Implementations normalize provider-specific events and message history into
 * shared transport shapes consumed by API routes and realtime streams.
 */
export interface IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  fetchHistory(sessionId: string, options?: FetchHistoryOptions): Promise<FetchHistoryResult>;

  /**
   * Permanently removes a provider-native session and its dependent data.
   * Used by Providers deletion before removing the CloudCLI index. Providers
   * with shared stores implement this instead of unlinking a transcript file.
   * Returns false only when the session is already absent; other failures
   * must reject so the index remains available for retry. The id is native,
   * never the app-facing id. Project files and unrelated sessions are retained.
   */
  deleteSessionData?(providerSessionId: string): Promise<boolean>;

  /**
   * Resolves where a conversation must resume from so that the turn identified
   * by `anchorId`, and everything after it, is replaced.
   *
   * `resumeThroughId` is the last transcript row to KEEP — resuming is
   * inclusive of it — or `null` when the edited turn is the first prompt and
   * the conversation should start over. `found` is false when `anchorId` is not
   * in the transcript, which the caller must report rather than guess at.
   *
   * Implemented only by providers whose transcripts have stable per-row
   * identity; its absence is what makes "edit this message" unavailable.
   */
  resolveEditAnchor?(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }>;

  /**
   * Rewinds the session so `keepThroughId` is the last row of its
   * conversation, and points the session at whatever provider session now
   * holds it. `null` keeps nothing: the conversation starts over.
   *
   * Implemented only by providers whose runtime cannot resume a transcript
   * partway and have to branch instead. Codex is one — it has no
   * resume-at-a-row, so the rewind is a `thread/fork` that leaves the pre-edit
   * thread on disk and moves the session onto the copy. Providers that can
   * resume partway leave this undefined, and the anchor is handed to their
   * runtime as a resume option instead; that is the difference the edit
   * gateway branches on.
   */
  rewindSession?(sessionId: string, keepThroughId: string | null): Promise<void>;

  /**
   * Synchronizes any deferred native session state (such as a terminal handoff
   * checkpoint) before mutating the session context.
   */
  prepareSessionAccess?(sessionId: string): void | Promise<void>;

  /**
   * Returns true while an interactive native terminal holds exclusive access to
   * this session and must disconnect before destructive actions run.
   */
  isTerminalAttached?(sessionId: string): boolean;

  /**
   * Reads what one agent of a workflow run did, from the transcript the run
   * wrote for it, with the status its journal gives it. Returns `null` when the
   * run left no transcript for that agent.
   *
   * Implemented only by providers whose runtime spawns workflow agents; its
   * absence is what makes an agent's timeline unavailable in the card.
   */
  readWorkflowAgentActivity?(
    sessionId: string,
    runId: string,
    agentId: string,
  ): Promise<WorkflowAgentActivity | null>;

  /**
   * True when `fetchHistory` parses a per-session transcript file at
   * `session.jsonl_path` and can safely use the stat-validated history cache.
   */
  readonly usesTranscriptFileCache?: boolean;

  /**
   * Whether conversation search should pre-filter sessions via ripgrep over
   * `jsonl_path` files. Defaults to `true` when omitted; database-backed and
   * managed-transcript providers set `false`.
   */
  readonly searchUsesTranscriptFile?: boolean;

  /**
   * Returns the root directory watched for external session artifact updates,
   * or `null` when this provider has no external transcript watcher.
   */
  watchRootDir?: () => string | null;

  /**
   * Filters filesystem watcher events to provider-specific session artifact
   * files. Defaults to `filePath.endsWith('.jsonl')` when omitted.
   */
  isWatchTargetFile?: (filePath: string) => boolean;

  /**
   * Optional hook invoked when a session is renamed in CloudCLI so providers
   * with native title metadata (such as Pi JSONL `session_info`) stay in sync.
   */
  renameSession?(session: ProviderSessionRecord, customName: string): Promise<void> | void;

  /**
   * Optional provider-owned conversation search iterator returning user-visible
   * messages for `session`. Consumed by `session-conversations-search.service.ts`.
   * Only a pre-authorized archived inspection row sets `includeArchived` to true.
   */
  searchMessages?(
    session: ProviderSessionRecord,
    context: {
      userId?: number; isAborted: () => boolean; includeArchived?: boolean;
      /** Roz inspections request visible text only and report otherwise silently skipped records. */
      onIncomplete?: () => void;
    },
  ): AsyncIterable<ProviderSearchableMessage> | Promise<ProviderSearchableMessage[]>;

  /** Optional cleanup hook invoked after a session's context is cleared. */
  onContextCleared?(sessionId: string): void;

  /** Optional cleanup hook invoked after a session is permanently deleted. */
  onSessionDeleted?(sessionId: string): void;
}

// ---------------------------
//----------------- PROVIDER SESSION SYNCHRONIZER INTERFACE ------------
/**
 * Session indexing contract for one provider.
 *
 * Implementations scan provider-specific session artifacts on disk and upsert
 * normalized session metadata into the database. The service layer uses this
 * interface for both full rescans and single-file incremental sync triggered
 * by filesystem watcher events.
 */
export interface IProviderSessionSynchronizer {
  /**
   * Scans provider session artifacts and upserts discovered sessions into DB.
   */
  synchronize(since?: Date): Promise<number>;

  /**
   * Parses and upserts one provider artifact. File-backed providers return one
   * session id; shared stores return every changed session id. Null or an empty
   * array means no session changed and must not trigger an activity broadcast.
   */
  synchronizeFile(filePath: string): Promise<string | string[] | null>;
}
