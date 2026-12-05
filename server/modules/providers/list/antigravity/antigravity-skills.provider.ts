import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderInvocation, ProviderSkillListOptions, ProviderSkillSource } from '@/shared/types.js';
import { AppError, findTopmostGitRoot } from '@/shared/utils.js';

const globalRoot = () => path.join(os.homedir(), '.gemini', 'config', 'skills');

/** Settings manages installed skill files. The composer obtains invocations separately from ACP. */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor(readonly listInvocations: (options?: ProviderSkillListOptions) => Promise<ProviderInvocation[]>) {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [{ scope: 'user', rootDir: globalRoot() }];
    if (workspacePath === os.homedir()) return sources;
    const root = await findTopmostGitRoot(workspacePath) ?? workspacePath;
    for (let directory = workspacePath; ; directory = path.dirname(directory)) {
      for (const folder of ['.agents', '.agent', '_agents', '_agent']) {
        sources.push({ scope: 'project', rootDir: path.join(directory, folder, 'skills') });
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
    const writable = skills.some(skill => skill.scope === 'user') && (await lstat(globalRoot())).isDirectory();
    return Promise.all(skills.map(async skill => {
      const parent = path.dirname(skill.sourcePath);
      return writable && skill.scope === 'user' && (await lstat(parent)).isDirectory()
        ? { ...skill, managedDirectory: path.basename(parent) } : skill;
    }));
  }
}
