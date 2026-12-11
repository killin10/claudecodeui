import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

/** Metadata directory name inside an assistant workspace root. Used by `roz-workspace.ts` and `roz-paths.ts`. */
export const ROZ_META_DIR = '.cloudcli-assistant';

/** Canonical path to a task artifact markdown file inside a workspace root. Used by `roz.service.ts`, `roz-events.ts`, and `roz-workspace.ts`. */
export function rozArtifactPath(root: string, taskId: string, version: number): string {
  return path.join(root, ROZ_META_DIR, 'artifacts', taskId, `${version}.md`);
}

/** Root directory holding managed per-session assistant workspaces alongside the SQLite database. Used by `roz.service.ts` and `roz-workspace.ts`. */
export function rozWorkspacesRoot(dbRoot = path.dirname(getDatabasePath())): string {
  return path.join(dbRoot, 'assistant-workspaces');
}
