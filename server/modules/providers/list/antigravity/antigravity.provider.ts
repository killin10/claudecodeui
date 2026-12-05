import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

import { acpChatDb } from '@/modules/database/index.js';
import { AcpRuntime } from '@/modules/providers/acp/acp-runtime.js';
import type { IProvider } from '@/shared/interfaces.js';
import { AppError, probeCliVersion } from '@/shared/utils.js';

function findAgy() {
  const filename = process.platform === 'win32' ? 'agy.exe' : 'agy';
  // Relative PATH entries would resolve against a different (user-selected) project at spawn time.
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const executable = path.join(directory, filename);
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {
      continue;
    }
  }
  return null;
}

function launch() {
  const executable = findAgy();
  if (!executable) throw new Error('Antigravity CLI (agy) was not found on the CloudCLI server PATH.');
  return { executable, args: ['acp'] };
}

const run = promisify(execFile);
const defaultModel = { value: 'acp-default', label: 'Antigravity CLI default' };

async function getSupportedModels() {
  const options = [defaultModel];
  const executable = findAgy();
  if (executable) {
    try {
      const lookup = run(executable, ['models'], { timeout: 15_000, windowsHide: true });
      lookup.child.stdin?.end();
      const { stdout } = await lookup;
      for (const line of stdout.split(/\r?\n/)) {
        const [value, label] = line.trim().split('\t');
        if (value && label) options.push({ value, label });
      }
    } catch {
      // Offline or signed-out installations can still use the native default.
    }
  }
  return { DEFAULT: defaultModel.value, OPTIONS: options };
}

const unsupported = async () => {
  throw new AppError('This operation is not supported by Antigravity Chat.', { statusCode: 400, code: 'NOT_SUPPORTED' });
};

function checkInstalled() {
  const executable = findAgy();
  return executable ? probeCliVersion(executable) : { installed: false, version: null, exitCode: null };
}

/** Registered only as an ordinary Chat provider. Cached credentials are used by agy itself. */
export const antigravityProvider: IProvider = {
  id: 'antigravity',
  runtime: new AcpRuntime('antigravity', launch, acpChatDb.save, acpChatDb.saveUsage),
  auth: {
    checkInstalled,
    async getStatus() {
      const { installed, version } = checkInstalled();
      return { provider: 'antigravity', installed, installedVersion: version, authenticated: installed ? null : false,
        email: null, method: null, error: installed ? 'Authentication is checked by agy when starting a turn.' : 'agy is not installed.' };
    },
  },
  models: {
    getSupportedModels,
    getCurrentActiveModel: async () => ({ model: 'acp-default', isFallback: true }),
  },
  sessions: { normalizeMessage: () => [], fetchHistory: acpChatDb.fetchHistory, deleteSessionData: unsupported },
  sessionSynchronizer: { synchronize: async () => 0, synchronizeFile: async () => null },
  skills: { listSkills: async () => [], addSkills: unsupported, removeSkill: unsupported },
  mcp: { supportsScope: () => false, listServers: async () => ({ local: [], user: [], project: [] }),
    listServersForScope: async () => [], upsertServer: unsupported, removeServer: unsupported },
};
