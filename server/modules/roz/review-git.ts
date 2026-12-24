import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { managedGitEnvironment } from '@/shared/index.js';

const execute = promisify(execFile);

/** Worker supplies read-only Git evidence independently of the provider’s tool permissions. */
export async function readReviewGit(cwd: string, baseSha?: string) {
  async function git(...args: string[]) {
    const command = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', ...args];
    try {
      // Disable external drivers, pagers and optional index refresh. On macOS also
      // confine repository-defined filters to a non-writing, offline sandbox.
      const options = { cwd, env: managedGitEnvironment(), timeout: 10000, maxBuffer: 4_000_000 };
      const result = process.platform === 'darwin'
        ? await execute('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write* network*)(allow file-write* (literal "/dev/null"))',
          '/usr/bin/git', ...command], options)
        : await execute('git', command, options);
      return result.stdout.length > 80000 ? result.stdout.slice(0, 80000) + '\n[truncated]' : result.stdout;
    } catch {
      return '[Git evidence unavailable; inspect files or escalate]';
    }
  }
  const diffArgs = ['diff','--no-ext-diff','--no-textconv','--ignore-submodules=all'];
  const [status, diff, staged, committed] = await Promise.all([
    git('status','--short','--ignore-submodules=all'), git(...diffArgs), git(...diffArgs,'--cached'),
    baseSha ? git(...diffArgs, baseSha, 'HEAD', '--') : undefined,
  ]);
  return { status, diff, staged, ...(committed !== undefined ? { committed } : {}) };
}
