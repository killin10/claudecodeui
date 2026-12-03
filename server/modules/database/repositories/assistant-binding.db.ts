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

/** Only a dispatched run may activate tools for a managed OpenCode session. */
export function activeAssistantBinding(directory: string, session: string | null) {
  if (!assistantWorkspace(directory)) return null;
  const row = getConnection()
    .prepare(
      `SELECT r.task,r.capability FROM agent_runs r JOIN agent_bindings b ON b.id=r.binding
    WHERE b.directory=? AND b.session=? AND r.submission=? AND r.state='active' AND r.session=b.session`,
    )
    .get(directory, session, dispatchIdentity.getStore() ?? '') as
    | { task: string; capability: string }
    | undefined;
  if (!row) throw new Error('Open this conversation from My Assistant to start a turn.');
  return row;
}
