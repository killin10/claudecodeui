import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** Worker supplies fixed read-only Git evidence without granting any reviewer a general shell. */
export async function readReviewGit(cwd: string) {
  async function git(...args: string[]) {
    const command = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', ...args];
    try {
      // Disable external drivers, pagers and optional index refresh. On macOS also
      // confine repository-defined filters to a non-writing, offline sandbox.
      const result = process.platform === 'darwin'
        ? await execute('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write* network*)(allow file-write* (literal "/dev/null"))',
          '/usr/bin/git', ...command], { cwd, timeout: 10000, maxBuffer: 4_000_000 })
        : await execute('git', command, { cwd, timeout: 10000, maxBuffer: 4_000_000 });
      return result.stdout.length > 80000 ? result.stdout.slice(0, 80000) + '\n[truncated]' : result.stdout;
    } catch {
      return '[Git evidence unavailable; inspect files or escalate]';
    }
  }
  const diffArgs = ['diff','--no-ext-diff','--no-textconv','--ignore-submodules=all'];
  const [status, diff, staged] = await Promise.all([
    git('status','--short','--ignore-submodules=all'), git(...diffArgs), git(...diffArgs,'--cached'),
  ]);
  return { status, diff, staged };
}
