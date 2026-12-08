import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

/** Metadata directory name inside an assistant workspace root. Used by `agent-workspace.ts` and `agent-paths.ts`. */
export const ASSISTANT_META_DIR = '.cloudcli-assistant';

/** Canonical path to a task artifact markdown file inside a workspace root. Used by `agent.service.ts`, `agent-events.ts`, and `agent-workspace.ts`. */
export function assistantArtifactPath(root: string, taskId: string, version: number): string {
  return path.join(root, ASSISTANT_META_DIR, 'artifacts', taskId, `${version}.md`);
}

/** Root directory holding managed per-binding assistant workspaces alongside the SQLite database. Used by `agent.service.ts` and `agent-workspace.ts`. */
export function assistantWorkspacesRoot(dbRoot = path.dirname(getDatabasePath())): string {
  return path.join(dbRoot, 'assistant-workspaces');
}
