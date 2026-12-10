import path from 'node:path';

import { assistantSession, projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  WS_OPEN_STATE,
  connectedClients,
  broadcastToConnectedClients,
} from '@/modules/websocket/services/websocket-state.service.js';
import { generateDisplayName, isOwnerScopedProvider } from '@/shared/index.js';
import type { SessionUpsertedEvent } from '@/shared/types.js';

function parseRecipientUserId(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function sendPerRecipientCounts(
  projectPath: string | null,
  buildPayload: (counts: { total: number; projectTotal: number }) => string,
): void {
  const countsByUser = new Map<number | null, string>();
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    const recipientUserId = parseRecipientUserId(client.userId);
    let payload = countsByUser.get(recipientUserId);
    if (payload === undefined) {
      payload = buildPayload({
        total: sessionsDb.getRecentSessionsPage(0, 0, recipientUserId).total,
        projectTotal: projectPath ? sessionsDb.countSessionsByProjectPath(projectPath, recipientUserId) : 0,
      });
      countsByUser.set(recipientUserId, payload);
    }
    client.send(payload);
  });
}

async function buildSessionUpsertedRecord(
  sessionIdOrProviderSessionId: string,
  options: { includeCounts?: boolean } = {},
): Promise<{ event: SessionUpsertedEvent; ownerUserId: number | null; projectPath: string | null } | null> {
  // Resolving by provider id first covers the watcher, which only ever sees
  // the id written in the transcript. For a row where the two ids are equal
  // — legacy rows, and any session indexed from disk before its mapping
  // existed — both lookups land on the same row anyway.
  let row = sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionById(sessionIdOrProviderSessionId);
  if (!row || row.isArchived || assistantSession(row.session_id)) {
    return null;
  }

  const projectPath = row.project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (project?.isArchived) return null;
  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);

  // Display-name discovery may yield; do not resurrect a row archived/deleted meanwhile.
  row = sessionsDb.getSessionById(row.session_id);
  if (!row || row.isArchived || (project && projectsDb.getProjectById(project.project_id)?.isArchived)) return null;

  const ownerUserId = isOwnerScopedProvider(row.provider) && row.user_id != null ? row.user_id : null;
  const includeCounts = options.includeCounts ?? true;

  const event: SessionUpsertedEvent = {
    kind: 'session_upserted',
    total: includeCounts ? sessionsDb.getRecentSessionsPage(0, 0, ownerUserId).total : 0,
    projectTotal: includeCounts && projectPath ? sessionsDb.countSessionsByProjectPath(projectPath, ownerUserId) : 0,
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id ?? null,
    // The column is a plain TEXT and typed as `string` on the row, but only
    // provider adapters ever write it.
    provider: row.provider as SessionUpsertedEvent['provider'],
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
      forkedFromSessionId: row.forked_from_session_id ?? null,
      forkAncestors: row.forked_from_session_id ? sessionsDb.getForkAncestors(row.session_id) : [],
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    timestamp: new Date().toISOString(),
  };

  return { event, ownerUserId, projectPath };
}

/**
 * The single producer of the `session_upserted` delta.
 *
 * The event carries everything a sidebar needs to upsert a session in place
 * (its summary plus the owning project's metadata), so clients never refetch
 * the whole project list because one transcript changed on disk.
 */
async function buildSessionUpsertedEvent(
  sessionIdOrProviderSessionId: string,
): Promise<SessionUpsertedEvent | null> {
  const record = await buildSessionUpsertedRecord(sessionIdOrProviderSessionId);
  return record?.event ?? null;
}

/** Announces one session. Used by the chat run registry when a run reports its provider-native id. */
export async function broadcastSessionUpserted(sessionIdOrProviderSessionId: string, metadataOnly = false): Promise<void> {
  if (connectedClients.size === 0) return;
  const record = await buildSessionUpsertedRecord(sessionIdOrProviderSessionId, { includeCounts: false });
  if (!record) return;
  const { event, ownerUserId, projectPath } = record;
  if (isOwnerScopedProvider(event.provider)) {
    if (ownerUserId != null) {
      const total = sessionsDb.getRecentSessionsPage(0, 0, ownerUserId).total;
      const projectTotal = projectPath ? sessionsDb.countSessionsByProjectPath(projectPath, ownerUserId) : 0;
      broadcastToConnectedClients(JSON.stringify({ ...event, total, projectTotal, metadataOnly }), ownerUserId);
    }
    return;
  }
  sendPerRecipientCounts(projectPath, ({ total, projectTotal }) =>
    JSON.stringify({ ...event, total, projectTotal, metadataOnly }),
  );
}

/**
 * Announces a batch of sessions. Used by the providers module's sessions
 * watcher, whose debounced flush can carry dozens of ids at once.
 * Each event is sent before building the next one, so a mutation during async
 * display-name discovery cannot overtake an older buffered event.
 */
export async function broadcastSessionUpsertedBatch(
  sessionIds: Iterable<string>,
): Promise<void> {
  for (const sessionId of sessionIds) {
    await broadcastSessionUpserted(sessionId);
  }
}

/** @internal Exported for the broadcast tests, which assert the payload shape directly. */
export { buildSessionUpsertedEvent };

/** Used by session mutations to remove rows from connected sidebars (scoped to owner for private providers). */
export function broadcastSessionRemoved(sessionId: string, projectPath: string | null, ownerUserId?: number | null): void {
  if (assistantSession(sessionId)) return;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (ownerUserId !== undefined && ownerUserId !== null) {
    const payload = JSON.stringify({
      kind: 'session_removed',
      sessionId,
      projectId: project?.project_id ?? null,
      total: sessionsDb.getRecentSessionsPage(0, 0, ownerUserId).total,
      projectTotal: projectPath ? sessionsDb.countSessionsByProjectPath(projectPath, ownerUserId) : 0,
    });
    broadcastToConnectedClients(payload, ownerUserId);
    return;
  }
  sendPerRecipientCounts(projectPath, ({ total, projectTotal }) =>
    JSON.stringify({
      kind: 'session_removed',
      sessionId,
      projectId: project?.project_id ?? null,
      total,
      projectTotal,
    }),
  );
}

/** Project archive/restore/delete changes list membership beyond a single row. */
export function broadcastSidebarInvalidated(): void {
  broadcastToConnectedClients([JSON.stringify({ kind: 'sidebar_invalidated' })]);
}

/**
 * Announces that one user's schedule changed (or was disabled/deleted by a session mutation)
 * so connected UI clients refresh schedule views immediately without polling.
 * Consumed by Schedules (`schedules.service.ts`) and Providers (`sessions.service.ts`).
 */
export function broadcastSchedulesChanged(
  userId: number,
  schedule: { scheduleId: string; sessionId: string },
): void {
  broadcastToConnectedClients(
    JSON.stringify({
      kind: 'schedules_changed',
      scheduleId: schedule.scheduleId,
      sessionId: schedule.sessionId,
      timestamp: new Date().toISOString(),
    }),
    userId,
  );
}
