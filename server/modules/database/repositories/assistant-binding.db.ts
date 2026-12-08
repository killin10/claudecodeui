import path from 'node:path';

import { AppError, dispatchIdentity } from '@/shared/index.js';

import { getConnection, getDatabasePath } from '../connection.js';

function hasAgentBindingsTable(): boolean {
  return Boolean(getConnection().prepare("SELECT 1 FROM sqlite_master WHERE name='agent_bindings'").get());
}

/** Provider and sidebar consumers identify assistant directories allocated exclusively by the task store. */
export function assistantWorkspace(directory: string | null | undefined) {
  return Boolean(
    directory &&
      path.dirname(path.resolve(directory)) ===
        path.resolve(path.dirname(getDatabasePath()), 'assistant-workspaces'),
  );
}

/** Shared project directories can contain ordinary and assistant sessions side by side. */
export function assistantSession(session: string | null | undefined) {
  if (!session || !hasAgentBindingsTable()) return false;
  return Boolean(
    getConnection()
      .prepare(
        `SELECT 1 FROM agent_bindings WHERE session=? OR session=(
           SELECT session_id FROM sessions WHERE provider_session_id=? LIMIT 1)`,
      )
      .get(session, session),
  );
}

/** Only a dispatched run may activate tools for a managed assistant session. */
export function activeAssistantBinding(directory: string, session: string | null) {
  if (!assistantWorkspace(directory) && !assistantSession(session)) return null;
  if (!hasAgentBindingsTable()) return null;
  const resolvedDirectory = path.resolve(directory);
  const row = getConnection()
    .prepare(
      `SELECT r.owner,r.task,CASE WHEN r.task<>'' AND json_extract(r.input,'$.reporting')='tools' THEN b.reportToken ELSE r.capability END AS capability,CASE WHEN json_extract(r.input,'$.interactive')=1 OR json_type(r.input,'$.authorizedSources')='array' THEN r.input END AS context FROM agent_runs r JOIN agent_bindings b ON b.id=r.binding
       WHERE COALESCE(NULLIF(b.cwd,''),b.directory) IN (?, ?) AND b.session=? AND r.submission=? AND r.state='active' AND r.session=b.session`,
    )
    .get(resolvedDirectory, directory, session, dispatchIdentity.getStore() ?? '') as
    | { owner: number; task: string; capability: string; context: string | null }
    | undefined;
  if (!row) {
    throw new AppError('Open this conversation from Assistant.', {
      statusCode: 403,
      code: 'ASSISTANT_SESSION_LOCKED',
    });
  }
  return row;
}

/** Older dispatcher turns stored their full context as native prompt text. Display the recorded user request. */
export function assistantHistoryRequest(session: string, content: string) {
  if (!content.startsWith('{"instructions":') || !hasAgentBindingsTable()) return content;
  const row = getConnection()
    .prepare(
      `SELECT json_extract(r.input,'$.request') AS request FROM agent_runs r
       JOIN session_submissions s ON s.id=r.submission WHERE r.session=? AND r.task='' AND (s.content=? OR r.input=?) LIMIT 1`,
    )
    .get(session, content, content) as { request: string } | undefined;
  return row?.request ?? content;
}
