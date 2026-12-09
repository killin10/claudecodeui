import { sessionMessagesDb } from '@/modules/database/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import { probeCliVersion } from '@/shared/utils.js';

import { preparePiAgent } from './pi-environment.js';
import { PiRpc } from './pi-rpc.js';
import { piRuntime } from './pi-runtime.js';

const defaultModel = { value: 'pi-default', label: 'Pi CLI default' };

async function getSupportedModels() {
  const options = [defaultModel];
  if (!probeCliVersion('pi').installed) return { DEFAULT: defaultModel.value, OPTIONS: options };
  const agent = await preparePiAgent();
  const rpc = new PiRpc(['--agent-dir', agent.directory, '--no-session', '--no-mcp', '--no-tools'],
    agent.directory, process.env, () => {});
  try {
    const data = await rpc.request('get_available_models');
    for (const model of data.models) {
      if (typeof model.provider !== 'string' || typeof model.id !== 'string') throw new Error('Invalid Pi model catalog.');
      const value = `${model.provider}/${model.id}`;
      options.push({ value, label: value });
    }
    return { DEFAULT: defaultModel.value, OPTIONS: options };
  } finally {
    await rpc.close();
    await agent.cleanup();
  }
}

async function unsupported(): Promise<never> {
  throw new Error('CloudCLI does not manage global Pi resources.');
}

/** Optional official RPC adapter for ordinary Chat and scoped personal-agent runs. */
export const piProvider: IProvider = {
  id: 'pi',
  runtime: piRuntime,
  models: {
    catalogPolicy: { usesNativeOptions: true, nativeAliasOnly: true },
    getSupportedModels,
    getCurrentActiveModel: async () => ({ model: defaultModel.value, isFallback: true }),
  },
  auth: {
    checkInstalled: () => probeCliVersion('pi'),
    async getStatus() {
      const { installed, version } = probeCliVersion('pi');
      return { provider: 'pi', installed, installedVersion: version, authenticated: installed ? null : false,
        email: null, method: null };
    },
  },
  sessions: { normalizeMessage: () => [], fetchHistory: (session, options) => sessionMessagesDb.fetchHistory(session, options) },
  sessionSynchronizer: { synchronize: async () => 0, synchronizeFile: async () => null },
  skills: { listSkills: async () => [], addSkills: unsupported, removeSkill: unsupported },
  mcp: { supportsScope: () => false, listServers: async () => ({ user: [], local: [], project: [] }),
    listServersForScope: async () => [], upsertServer: unsupported, removeServer: unsupported },
};
