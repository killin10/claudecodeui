import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { getConnection, getDatabasePath } from '../connection.js';

/** Dispatcher supplies the authoritative submission identity to runtime adapters. */
export const dispatchIdentity = new AsyncLocalStorage<string>();

/** Provider and sidebar consumers identify assistant directories allocated exclusively by the task store. */
export function assistantWorkspace(directory: string | null | undefined) {
  return Boolean(
    directory &&
      path.dirname(path.resolve(directory)) ===
        path.resolve(path.dirname(getDatabasePath()), 'assistant-workspaces'),
  );
}

/** Only a dispatched run may activate tools for a managed assistant session. */
export function activeAssistantBinding(directory: string, session: string | null) {
  if (!assistantWorkspace(directory)) return null;
  const row = getConnection()
    .prepare(
      `SELECT r.task,r.capability,CASE WHEN json_type(r.input,'$.authorizedSources')='array' THEN r.input END AS context FROM agent_runs r JOIN agent_bindings b ON b.id=r.binding
    WHERE b.directory=? AND b.session=? AND r.submission=? AND r.state='active' AND r.session=b.session`,
    )
    .get(directory, session, dispatchIdentity.getStore() ?? '') as
    | { task: string; capability: string; context: string | null }
    | undefined;
  if (!row) throw new Error('Open this conversation from My Assistant to start a turn.');
  return row;
}

/** Native session HTTP and websocket routes use the binding owner, independent of ordinary workspace sharing. */
export function canAccessAssistantSession(session: string, owner: unknown) {
  const row = getConnection()
    .prepare(
      `SELECT b.owner FROM sessions s JOIN agent_bindings b
    ON b.directory=s.project_path WHERE s.session_id=? OR s.provider_session_id=? LIMIT 1`,
    )
    .get(session, session) as { owner: number } | undefined;
  return !row || row.owner === Number(owner);
}

/** Older dispatcher turns stored their full context as native prompt text. Display the recorded user request. */
export function assistantHistoryRequest(session: string, content: string) {
  if (!content.startsWith('{"instructions":')) return content;
  const row = getConnection()
    .prepare(
      `SELECT json_extract(r.input,'$.request') AS request FROM agent_runs r
    JOIN session_submissions s ON s.id=r.submission WHERE r.session=? AND r.task='' AND (s.content=? OR r.input=?) LIMIT 1`,
    )
    .get(session, content, content) as { request: string } | undefined;
  return row?.request ?? content;
}
