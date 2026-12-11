export { initializeDatabase } from '@/modules/database/init-db.js';
// sessionMessagesDb: used by Providers and Database sessions repository for managed SQLite conversation transcripts.
export { sessionMessagesDb } from '@/modules/database/repositories/session-messages.db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { digestQueueDb } from './repositories/digest-queue.db.js';
export { sessionDigestsDb } from './repositories/session-digests.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
// sessionExtensionsDb: used by Providers and Database repositories for unified session context windows, ACP session USD cost, OpenCode previous_agent, and Antigravity terminal checkpoints.
export { sessionExtensionsDb } from '@/modules/database/repositories/session-extensions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb and INTERNAL_USER_PREFERENCE_KEYS: used by User, Session Control, Personal Agent, and Providers (`piApprovalStore`) to persist per-user settings and isolate internal approval rules.
export { INTERNAL_USER_PREFERENCE_KEYS, userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';

// Unified idempotency receipts shared by session-control, schedules, and personal-agent.
export { idempotencyReceiptsDb } from './repositories/idempotency-receipts.db.js';

// Session control API and chat gateway share durable submission and permission state.
export { sessionControlDb } from './repositories/session-control.db.js';

// Used by the built-in schedule service for task and trigger persistence.
export { schedulesDb } from './repositories/schedules.db.js';
// Used by Providers, Session Control, Schedules, and WebSocket to identify assistant sessions/workspaces and look up active contexts.
export {
  assistantHistoryRequest,
  assistantSession,
  assistantWorkspace,
  findActiveAssistantContext,
} from './repositories/assistant-session.db.js';
// Used by the personal-agent module for all agent_* persistence and cross-table run lookups.
export { personalAgentDb } from './repositories/personal-agent.db.js';
