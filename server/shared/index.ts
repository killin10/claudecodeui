export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { safeRunToolName, createCompleteMessage, createNormalizedMessage, isAssistantReply, redactSessionText } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';

// The top-level CLI uses shared environment, output and version checks.
export type { CliApplication, CliCommandDefinition, CliCommandFamily, CliOptions, CliEnvironment, CliFileSystem, CliOutput, CliPackageMetadata, SandboxCommandService } from './types.js';
export { isNewerVersion, isReleaseVersion, readUploadMaxFileSizeMegabytes, stripAnsiSequences, terminalTextStyles } from './utils.js';

// Database and Providers share the persisted session-pin summary contract.
export type { SessionPinRecord } from './types.js';
// Session Control validates Roz overrides against the provider's execution catalog.
export type { ProviderModelsDefinition } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, WorkflowAgentActivity } from './types.js';
// Providers resolves Codex variants and streams decompressed history through these helpers.
export { codexRolloutPaths, isCodexRollout, readJsonlLines, resolveCodexRollout } from './utils.js';
export { scheduleTiming, nextScheduleTime } from './schedule-timing.js';
export { sliceTailPage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata; Projects and WebSocket share project display-name resolution.
export { canonicalFuturePath, generateDisplayName, managedGitEnvironment, normalizeProjectPath } from './utils.js';
export type { SessionForkAncestor } from './types.js';
// Session Control, Roz, and Providers share the active submission AsyncLocalStorage and fork-only domain contracts.
// eslint-disable-next-line boundaries/no-unknown
export { rozProviders, dispatchIdentity } from './fork-utils.js';
export type {
  ActiveRozRunContext,
  RozArtifact,
  RozDetail,
  RozExecution,
  RozMessage,
  RozMemoryTask,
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
  RozHostStrings,
  RozMcpJsonRpcHandler,
  RozProviderHooks,
  RozWorkspaceRow,
  RuntimeRunInterceptor,
  SaveMcpServerToProvidersInput,
  SessionSubmission,
// eslint-disable-next-line boundaries/no-unknown
} from './fork-types.js';
// Database, Providers, Session Control, Git, Commands, and WebSocket share provider policy, validation, and HTTP middleware utilities.
export {
  AUTOMATION_PERMISSION_MODE_MAP,
  createAutomationErrorHandler,
  createAutomationJsonParser,
  cursor,
  enumField,
  fields,
  fingerprint,
  hasExternalTranscriptWatcher,
  invalid,
  isManagedTranscriptProvider,
  isOwnerScopedProvider,
  LLM_PROVIDER_LABELS,
  LLM_PROVIDERS,
  MANAGED_TRANSCRIPT_PROVIDERS,
  OWNER_SCOPED_PROVIDERS,
  pageSize,
  readCursor,
  stringField,
// eslint-disable-next-line boundaries/no-unknown
} from './fork-utils.js';
