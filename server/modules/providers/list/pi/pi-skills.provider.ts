import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderInvocation,
  ProviderSkill,
  ProviderSkillCreateInput,
  ProviderSkillListOptions,
  ProviderSkillRemoveInput,
  ProviderSkillSource,
} from '@/shared/types.js';
import { AppError, addUniqueProviderSkillSource, findTopmostGitRoot, probeCliVersion } from '@/shared/utils.js';

import { getPiAgentSourceDir, PI_CHAT_BASE_FLAGS, resolvePiAgentConfig } from './pi-environment.js';
import { PiRpc } from './pi-rpc.js';

const INVOCATION_CACHE_TTL_MS = 60_000;
const PI_SKILL_COMMAND_PREFIX = '/skill:';

/** Built-in TUI commands omitted by Pi's `get_commands` RPC that CloudCLI maps to native RPC commands. */
const PI_BUILTIN_INVOCATIONS: readonly ProviderInvocation[] = [
  {
    name: '/compact',
    description: 'Compact conversation context (optional custom instructions)',
    kind: 'command',
  },
];

/**
 * Merges CloudCLI-supported built-in Pi slash commands (e.g. `/compact`) into discovered
 * `get_commands` invocations and orders non-skill commands before `/skill:*` invocations
 * so array order matches `CommandMenu`'s visual `builtin -> skill` grouping.
 * Used by `pi-skills.provider.ts` and Pi unit tests.
 */
export function mergePiBuiltinInvocations(discovered: ProviderInvocation[]): ProviderInvocation[] {
  const seen = new Set(discovered.map((item) => item.name.toLowerCase()));
  const extras = PI_BUILTIN_INVOCATIONS.filter((item) => !seen.has(item.name.toLowerCase()));
  const combined = [...extras, ...discovered];
  const commands = combined.filter((item) => item.kind !== 'skill');
  const skills = combined.filter((item) => item.kind === 'skill');
  return [...commands, ...skills];
}

function getGlobalPiSkillsDir(): string {
  return path.join(getPiAgentSourceDir(), 'skills');
}

async function probePiInvocations(cwd: string): Promise<ProviderInvocation[]> {
  if (!probeCliVersion('pi').installed) return [];
  const agent = await resolvePiAgentConfig();
  const rpc = new PiRpc(
    [...PI_CHAT_BASE_FLAGS, '--agent-dir', agent.agentDir, '--no-session', '--no-mcp', '--no-tools'],
    cwd,
    process.env,
    () => {},
  );
  try {
    const data = await rpc.request('get_commands', {}, 15_000);
    const rawCommands = Array.isArray(data.commands) ? (data.commands as AnyRecord[]) : [];
    const results: ProviderInvocation[] = [];
    for (const command of rawCommands) {
      if (typeof command.name !== 'string' || !command.name.trim()) continue;
      const name = command.name.startsWith('/') ? command.name : `/${command.name}`;
      results.push({
        name,
        description: typeof command.description === 'string' ? command.description : '',
        kind: command.source === 'skill' ? 'skill' : 'command',
      });
    }
    return mergePiBuiltinInvocations(results);
  } catch {
    return mergePiBuiltinInvocations([]);
  } finally {
    await rpc.close();
  }
}

/**
 * Discovers Pi skills (`~/.pi/agent/skills`, `~/.agents/skills`, project `.pi/skills` & `.agents/skills`)
 * and native slash invocations (`get_commands` RPC for `/skill:*` and prompt templates).
 * Used by `list/pi/pi.provider.ts`.
 */
export class PiSkillsProvider extends SkillsProvider {
  private readonly invocationCache = new Map<string, { expiresAt: number; commands: ProviderInvocation[] }>();
  private readonly pendingInvocations = new Map<string, Promise<ProviderInvocation[]>>();

  constructor() {
    super('pi');
  }

  async listInvocations(options?: ProviderSkillListOptions): Promise<ProviderInvocation[]> {
    const cwd = path.resolve(options?.workspacePath ?? process.cwd());
    const cached = this.invocationCache.get(cwd);
    if (cached && cached.expiresAt > Date.now()) {
      return [...cached.commands];
    }
    const existing = this.pendingInvocations.get(cwd);
    if (existing) return existing;

    const pending = probePiInvocations(cwd)
      .then((commands) => {
        this.invocationCache.set(cwd, { expiresAt: Date.now() + INVOCATION_CACHE_TTL_MS, commands });
        return [...commands];
      })
      .finally(() => this.pendingInvocations.delete(cwd));
    this.pendingInvocations.set(cwd, pending);
    return pending;
  }

  async addSkills(input: ProviderSkillCreateInput): Promise<ProviderSkill[]> {
    const added = await super.addSkills(input);
    this.invocationCache.clear();
    return added;
  }

  async removeSkill(
    input: ProviderSkillRemoveInput,
  ): Promise<{ removed: boolean; provider: LLMProvider; directoryName: string }> {
    const result = await super.removeSkill(input);
    this.invocationCache.clear();
    return result;
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const globalPiRoot = getGlobalPiSkillsDir();
    const sources: ProviderSkillSource[] = [];
    const seen = new Set<string>();
    addUniqueProviderSkillSource(sources, seen, {
      scope: 'user',
      rootDir: globalPiRoot,
      commandPrefix: PI_SKILL_COMMAND_PREFIX,
    });
    addUniqueProviderSkillSource(sources, seen, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agents', 'skills'),
      commandPrefix: PI_SKILL_COMMAND_PREFIX,
    });

    if (workspacePath === os.homedir()) return sources;
    const root = await findTopmostGitRoot(workspacePath) ?? workspacePath;
    for (let directory = workspacePath; ; directory = path.dirname(directory)) {
      for (const relative of [path.join('.pi', 'skills'), path.join('.pi', 'agent', 'skills'), path.join('.agents', 'skills')]) {
        addUniqueProviderSkillSource(sources, seen, {
          scope: 'project',
          rootDir: path.join(directory, relative),
          commandPrefix: PI_SKILL_COMMAND_PREFIX,
        });
      }
      if (directory === root) break;
    }
    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    const rootDir = getGlobalPiSkillsDir();
    const info = await lstat(rootDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && !info.isDirectory()) {
      throw new AppError('Managed Pi skills require a real skills directory.', {
        code: 'PI_SKILLS_READ_ONLY',
        statusCode: 400,
      });
    }
    return { scope: 'user', rootDir, commandPrefix: PI_SKILL_COMMAND_PREFIX };
  }

  async listSkills(options?: ProviderSkillListOptions) {
    const skills = await super.listSkills({ workspacePath: options?.workspacePath ?? os.homedir() });
    const managedRoot = getGlobalPiSkillsDir();
    const inManagedRoot = (file: string) => path.dirname(path.dirname(file)) === managedRoot;
    const writable = skills.some((skill) => inManagedRoot(skill.sourcePath))
      && (await lstat(managedRoot).catch(() => null))?.isDirectory() === true;
    return Promise.all(skills.map(async (skill) => {
      const parent = path.dirname(skill.sourcePath);
      const isDir = writable && inManagedRoot(skill.sourcePath)
        && (await lstat(parent).catch(() => null))?.isDirectory() === true;
      return isDir ? { ...skill, managedDirectory: path.basename(parent) } : skill;
    }));
  }
}
