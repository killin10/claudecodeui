import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { acpChatDb } from '@/modules/database/index.js';
import { AcpRuntime } from '@/modules/providers/acp/acp-runtime.js';
import { AcpClient } from '@/modules/providers/acp/acp-client.js';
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

/** Git's draft generator supplies the staged diff and needs only the assistant's final text. */
export async function generateAntigravityDraft(model: string, prompt: string) {
  const { executable } = launch();
  const cwd = await mkdtemp(path.join(tmpdir(), 'cloudcli-agy-draft-'));
  let client: AcpClient | undefined;
  let text = '';
  try {
    client = new AcpClient(executable, ['acp', '--sandbox'], cwd, {
      update: ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') text += update.content.text;
      },
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    await client.initialize();
    const id = await client.open(null);
    await client.configure(id, model, 'plan');
    const result = await client.prompt(id, [{ type: 'text', text: prompt }], 120_000);
    if (result.stopReason !== 'end_turn') throw new Error(`Antigravity draft stopped: ${result.stopReason}`);
    return text.trim();
  } finally {
    await client?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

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

const runtime = new AcpRuntime('antigravity', launch, acpChatDb.save, acpChatDb.saveUsage);

/** Registered only as an ordinary Chat provider. Cached credentials are used by agy itself. */
export const antigravityProvider: IProvider = {
  id: 'antigravity',
  runtime,
  fork: {
    requiresTranscriptFile: false,
    async forkSession({ sessionId, providerSessionId, projectPath, upToAnchorId }) {
      if (upToAnchorId) throw new AppError('Antigravity supports only whole-session forks.', { statusCode: 409, code: 'FORK_ANCHOR_UNSUPPORTED' });
      return { providerSessionId: await runtime.fork(sessionId, providerSessionId, projectPath), jsonlPath: null };
    },
  },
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
