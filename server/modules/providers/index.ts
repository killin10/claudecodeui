export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService, registerRuntimeRunInterceptor } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';
export { providerTokenUsageService } from './services/provider-token-usage.service.js';

// sessionsService: used by WebSocket to resolve edit resume points and by
// Projects to permanently delete indexed sessions through their providers.
export { searchConversations } from './services/session-conversations-search.service.js';
export { sessionsService } from './services/sessions.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
// Server shutdown drains private and pooled OpenCode children before process.exit.
export { shutdownOpenCodeServers } from './list/opencode/opencode-server.provider.js';
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

// resolveCodexCommandLine: used by the websocket module's Shell tab to start
// the same Codex install that chats run.
export { resolveCodexCommandLine } from './list/codex/codex-cli.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// sideQuestionsService: used by the websocket module's `chat.side_question` handler and
// the provider routes' side-question endpoints. State is in memory; a new
// service instance starts empty, as after a CloudCLI restart.
export {
  createSideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  MAX_SIDE_QUESTIONS_PER_SESSION,
  sideQuestionsService,
} from './services/side-questions.service.js';

// generateProviderCommitMessage: used by the Git module to generate headless commit drafts.
export { generateDigestDraft, supportsDigestDraft } from './services/digest-draft.service.js';
export { generateProviderCommitMessage } from './services/commit-message.service.js';

// Roz provider-neutral helpers for workspace relocation, history checks, automation cleanup, and background hosts.
export {
  cancelProviderRozAutomations,
  isProviderNativeHistoryAvailable,
  maintainRozBackgroundHosts,
  relocateRozThread,
} from './services/roz-directory.service.js';

// openAntigravityTerminal: used by the WebSocket Shell tab for native Antigravity PTY handoff.
export { openAntigravityTerminal, shutdownAntigravity } from './list/antigravity/antigravity.provider.js';

// Roz MCP bridge exports: thin provider-side hook/context registry consumed by Roz and tests.
export {
  getRozMcpEndpointUrl,
  registerRozProviderHooks,
  resolveActiveRozContext,
} from './services/roz-mcp-bridge.service.js';
