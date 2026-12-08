import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { broadcastSidebarInvalidated } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

/**
 * - **Soft delete** (`force` false): set `isArchived` on the `projects` row (hide from the active list; DB only).
 * - **Force** (`force` true): delete each indexed session through its provider
 *   before removing the project. A failure leaves the project and remaining
 *   sessions available for retry; project source files are never removed.
 */
export async function deleteOrArchiveProject(
  projectId: string,
  force: boolean,
  userId?: number | null,
): Promise<void> {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  if (!force) {
    projectsDb.updateProjectIsArchivedById(projectId, true);
    broadcastSidebarInvalidated();
    return;
  }

  const sessions = sessionsDb.getSessionsByProjectPathIncludingArchived(row.project_path, undefined, {
    allowUnscoped: true,
  });
  for (const session of sessions) {
    if (!sessionsDb.canAccessSession(session.session_id, userId)) {
      throw new AppError('Cannot permanently delete a project containing private sessions owned by another user.', {
        code: 'PROJECT_DELETE_FORBIDDEN',
        statusCode: 403,
      });
    }
  }
  for (const session of sessions) {
    await sessionsService.deleteOrArchiveSessionById(session.session_id, {
      force: true,
      deletedFromDisk: true,
    });
  }
  projectsDb.deleteProjectById(projectId);
  broadcastSidebarInvalidated();
}

/**
 * Restores one archived project row back into the active project list.
 */
export function restoreArchivedProject(projectId: string): void {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  projectsDb.updateProjectIsArchivedById(projectId, false);
  broadcastSidebarInvalidated();
}
