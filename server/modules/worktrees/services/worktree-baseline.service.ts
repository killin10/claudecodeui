import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { managedGitEnvironment, type RozWorktree } from '@/shared/index.js';

import { managedGit as git, runGitCommand } from './worktree-git.service.js';

async function ref(cwd: string, name: string) {
  const rows = await git(cwd, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)', name);
  const exact = rows.split('\n').map(row => row.split(' ')).find(([key]) => key === name);
  if (!exact) return;
  if (exact[2] || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(exact[1])) throw new Error('基线引用无效。');
  return git(cwd, 'rev-parse', '--verify', exact[1] + '^{commit}');
}

/** Managed maintenance batches exact refspecs. Only returned OIDs are evidence for this sweep. */
export async function refreshBaselines(cwd: string, names: string[]) {
  const fresh = new Map<string, string>();
  if (!names.length || !(await git(cwd, 'remote')).split('\n').includes('origin')) return fresh;
  for (const name of names) {
    await git(cwd, 'check-ref-format', 'refs/heads/' + name);
    // A symbolic destination could redirect a tracking update into a local branch.
    try {
      await git(cwd, 'symbolic-ref', '-q', 'refs/remotes/origin/' + name);
      throw new Error('远端跟踪引用不明确。');
    } catch (error) {
      if ((error as { exitCode?: number }).exitCode !== 1) throw error;
    }
  }
  await git(cwd, 'fetch', '--atomic', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules',
    '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', 'origin',
    ...names.map(name => `+refs/heads/${name}:refs/remotes/origin/${name}`));
  for (const name of names) {
    const oid = await ref(cwd, 'refs/remotes/origin/' + name);
    if (oid) fresh.set(name, oid);
  }
  return fresh;
}

async function baselines(w: RozWorktree, fresh?: string) {
  if (!w.baseline || w.baseline === w.branch) return [];
  await git(w.repoRoot, 'check-ref-format', 'refs/heads/' + w.baseline);
  const local = await ref(w.repoRoot, 'refs/heads/' + w.baseline);
  const remote = fresh && await ref(w.repoRoot, 'refs/remotes/origin/' + w.baseline);
  return [...new Set([...(local ? [local] : []), ...(remote && fresh === remote ? [remote] : [])])];
}

async function ancestor(cwd: string, tip: string, base: string) {
  try { await git(cwd, 'merge-base', '--is-ancestor', tip, base); return true; }
  catch (error) {
    if ((error as { exitCode?: number }).exitCode !== 1) throw error;
    return false;
  }
}

// merge-tree writes objects even on conflict. Never point its writable store at the source,
// invoke a configured external merge driver, or accept stdout from a failed command.
async function equivalent(w: RozWorktree, base: string, tip: string) {
  const cwd = w.repoRoot;
  if (!await git(cwd, 'merge-base', base, tip)) return false;
  if (/^merge\..+\.driver$/im.test(await git(cwd, 'config', '--name-only', '--list'))) return false;
  const tree = await git(cwd, 'rev-parse', '--verify', base + '^{tree}');
  const objects = path.join(w.commonDir, 'objects');
  const tmp = await mkdtemp(path.join(tmpdir(), 'roz-merge-'));
  try {
    const { stdout } = await runGitCommand(['merge-tree', '--write-tree', '--no-messages', base, tip], cwd, {
      timeout: 15000, env: { ...managedGitEnvironment(), GIT_OBJECT_DIRECTORY: tmp,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.includes(path.delimiter) ? JSON.stringify(objects) : objects },
    });
    return stdout.split('\n', 1)[0] === tree;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

/** Cleanup uses this same predicate before claiming, before remove and before conditional branch deletion. */
export async function mergedIntoBaseline(w: RozWorktree, tip: string, fresh?: string) {
  const candidates = await baselines(w, fresh);
  for (const base of candidates) {
    if (await ancestor(w.repoRoot, tip, base)) return { mergedBaseSha: base, mergeKind: 'ancestor' as const };
  }
  // An external starting commit is not a task delta. Require actual inclusion for B.
  if (tip !== w.baseSha) for (const base of candidates) {
    if (await equivalent(w, base, tip).catch(() => false)) return { mergedBaseSha: base, mergeKind: 'squash' as const };
  }
}

/** Managed checkout resolves a new base outside the local queue; stale tracking refs never qualify. */
export async function rebuildBase(w: RozWorktree, replacement = false) {
  const { baseline } = w;
  const fresh = baseline ? await refreshBaselines(w.repoRoot, [baseline]).catch(() => undefined) : undefined;
  const candidates = await baselines(w, baseline ? fresh?.get(baseline) : undefined);
  const required = replacement ? undefined : w.mergeKind === 'squash' ? w.mergedBaseSha : w.tip;
  if (!replacement && !required) throw new Error('无法确认原分支的合入记录。');
  let latest: string | undefined;
  for (const base of candidates) {
    if (required && !await ancestor(w.repoRoot, required, base)) continue;
    if (!latest || await ancestor(w.repoRoot, latest, base)) latest = base;
  }
  if (latest) return latest;
  if (!replacement && w.tip === w.baseSha && w.baseSha) return git(w.repoRoot, 'rev-parse', '--verify', w.baseSha + '^{commit}');
  throw new Error('无法确认可恢复的基线，请核对后重试。');
}
