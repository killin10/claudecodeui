export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { createCompleteMessage, createNormalizedMessage } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';

// Database and Providers share the persisted session-pin summary contract.
export type { SessionPinRecord } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, WorkflowAgentActivity } from './types.js';
export { sliceTailPage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata.
export { normalizeProjectPath } from './utils.js';
export type { SessionForkAncestor } from './types.js';
// Providers MCP multi-provider save payload shared by routes and MCP service.
export type { SaveMcpServerToProvidersInput } from './types.js';
// CLI subcommands share the parsed command-line options contract through this barrel.
export type { SessionCliOptions } from './types.js';
// Session Control, Personal Agent, and Providers share the active submission AsyncLocalStorage and domain contracts.
export { assistantProviders, dispatchIdentity } from './utils.js';
export type {
  AgentArtifact,
  AgentDetail,
  AgentExecution,
  AgentMessage,
  AgentOutputFile,
  AgentRun,
  AgentSettings,
  AgentStatus,
  AgentTask,
  AgentTaskEvent,
  PersonalAgentWorkspaceRow,
  SessionSubmission,
} from './types.js';
// Database, Providers, Session Control, Schedules, Git, Commands, and WebSocket share provider policy, HTTP middleware, and tail-read utilities.
export {
  AUTOMATION_PERMISSION_MODE_MAP,
  AUTOMATION_PERMISSION_MODES,
  createAutomationErrorHandler,
  createAutomationJsonParser,
  hasExternalTranscriptWatcher,
  isAcpStoredProvider,
  isOwnerScopedProvider,
  LLM_PROVIDER_LABELS,
  LLM_PROVIDERS,
  readFileTailUtf8,
} from './utils.js';
