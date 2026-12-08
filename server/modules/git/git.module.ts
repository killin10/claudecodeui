import * as fs from 'node:fs/promises';

import spawn from 'cross-spawn';

import { generateProviderCommitMessage } from '@/modules/providers/index.js';
import { projectsDb, sessionsDb } from '@/modules/database/index.js';

import { createGitRouter } from './git.routes.js';

type GitExternalDependencies = Pick<
  Parameters<typeof createGitRouter>[0],
  'queryClaude' | 'queryCursor'
>;

/** Assembles the Git router with runners from the centralized provider runtime service. */
export function createGitModule(externalDependencies: GitExternalDependencies) {
  return createGitRouter({
    generateProviderCommitMessage,
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
    resolveSessionModelById: (sessionId, provider) => {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session || (session.provider && session.provider !== provider)) return null;
      return session.model?.trim() || null;
    },
    ...externalDependencies,
  });
}
