export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by WebSocket to resolve edit resume points and by
// Projects to permanently delete indexed sessions through their providers.
export { sessionsService } from './services/sessions.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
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
export { generateProviderCommitMessage } from './services/commit-message.service.js';

// Personal Agent provider-neutral helpers for workspace relocation, history checks, and automation cleanup.
export {
  cancelProviderAssistantAutomations,
  isProviderNativeHistoryAvailable,
  relocateAssistantThread,
} from './services/assistant-directory.service.js';

// maintainOpenCodeBackgroundHost: used by Personal Agent's worker to keep native automations dispatchable.
export { maintainOpenCodeBackgroundHost } from './list/opencode/opencode-server.provider.js';

// openAntigravityTerminal: used by the WebSocket Shell tab for native Antigravity PTY handoff.
export { openAntigravityTerminal } from './list/antigravity/antigravity.provider.js';

// registerAssistantProviderHooks & resolveActiveAssistantBinding: used by the server composition root
// and Personal Agent tests so Providers invokes personal-agent hooks and enforces assistant binding authorization.
export {
  registerAssistantProviderHooks,
  resolveActiveAssistantBinding,
} from './services/assistant-mcp-bridge.service.js';
