import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderInvocation, ProviderSkillListOptions, ProviderSkillSource } from '@/shared/types.js';
import { AppError, addUniqueProviderSkillSource, findTopmostGitRoot, readJsonConfig, readObjectRecord } from '@/shared/utils.js';

const globalRoot = () => path.join(os.homedir(), '.gemini', 'config', 'skills');

/** Settings manages installed skill files. The composer obtains invocations separately from ACP. */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor(readonly listInvocations: (options?: ProviderSkillListOptions) => Promise<ProviderInvocation[]>) {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [{ scope: 'user', rootDir: globalRoot() }];
    const seen = new Set([globalRoot()]);
    const config = await readJsonConfig(path.join(os.homedir(), '.gemini', 'config', 'skills.json'));
    for (const entry of Array.isArray(config.entries) ? config.entries : []) {
      const directory = readObjectRecord(entry)?.path;
      if (typeof directory === 'string' && path.isAbsolute(directory)) {
        addUniqueProviderSkillSource(sources, seen, { scope: 'user', rootDir: directory });
      }
    }
    if (workspacePath === os.homedir()) return sources;
    const root = await findTopmostGitRoot(workspacePath) ?? workspacePath;
    for (let directory = workspacePath; ; directory = path.dirname(directory)) {
      for (const folder of ['.agents', '.agent', '_agents', '_agent']) {
        addUniqueProviderSkillSource(sources, seen, { scope: 'project', rootDir: path.join(directory, folder, 'skills') });
      }
      if (directory === root) break;
    }
    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    const rootDir = globalRoot();
    const stat = await lstat(rootDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && !stat.isDirectory()) {
      throw new AppError('Managed Antigravity skills require a real skills directory.', { code: 'AGY_SKILLS_READ_ONLY', statusCode: 400 });
    }
    return { scope: 'user', rootDir };
  }

  async listSkills(options?: ProviderSkillListOptions) {
    const skills = await super.listSkills({ workspacePath: options?.workspacePath ?? os.homedir() });
    const managedRoot = globalRoot();
    const inManagedRoot = (file: string) => path.dirname(path.dirname(file)) === managedRoot;
    const writable = skills.some(skill => inManagedRoot(skill.sourcePath)) && (await lstat(managedRoot)).isDirectory();
    return Promise.all(skills.map(async skill => {
      const parent = path.dirname(skill.sourcePath);
      return writable && inManagedRoot(skill.sourcePath) && (await lstat(parent)).isDirectory()
        ? { ...skill, managedDirectory: path.basename(parent) } : skill;
    }));
  }
}
