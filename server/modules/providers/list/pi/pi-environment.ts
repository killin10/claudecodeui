import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

/** CLI flags that fully isolate ephemeral Pi RPC runs (catalog probe, headless draft, assistant). Used by `list/pi/*`. */
export const PI_ISOLATED_FLAGS = [
  '--offline',
  '--no-approve',
  '-ne',
  '-ns',
  '-nc',
  '-np',
  '--no-themes',
] as const;

/** CLI flags for ordinary Pi coding chats: keeps project context (`AGENTS.md`/`CLAUDE.md`) while keeping extensions/MCP isolated. Used by `list/pi/pi-runtime.ts`. */
export const PI_CHAT_BASE_FLAGS = [
  '--offline',
  '--no-approve',
  '-ne',
  '-ns',
  '-np',
  '--no-themes',
] as const;

/** Resolves Pi's configured agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). Used by `list/pi/*`. */
export function getPiAgentSourceDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent');
}

/** Reads Pi's configured `defaultProvider/defaultModel` from `settings.json`, or null if absent. Used by `list/pi/*`. */
export async function readPiDefaultModel(sourceDir = getPiAgentSourceDir()): Promise<string | null> {
  const settingsPath = path.join(sourceDir, 'settings.json');
  if (!existsSync(settingsPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
    };
    if (typeof parsed.defaultProvider === 'string' && parsed.defaultProvider.trim()
      && typeof parsed.defaultModel === 'string' && parsed.defaultModel.trim()) {
      return `${parsed.defaultProvider.trim()}/${parsed.defaultModel.trim()}`;
    }
  } catch {
    // Ignore malformed user settings and fall back to Pi's built-in default.
  }
  return null;
}

/** Computes a lightweight mtime/size fingerprint of Pi's local auth/model config files for catalog caching. Used by `list/pi/pi-models.provider.ts`. */
export async function fingerprintPiConfigFiles(sourceDir = getPiAgentSourceDir()): Promise<string> {
  const names = ['auth.json', 'models.json', 'models-store.json', 'settings.json'];
  const parts = await Promise.all(names.map(async (name) => {
    try {
      const info = await stat(path.join(sourceDir, name));
      return `${name}:${info.size}:${info.mtimeMs}`;
    } catch {
      return `${name}:absent`;
    }
  }));
  return parts.join('|');
}

/**
 * Creates a temporary Pi agent directory retaining auth and model configuration
 * while isolating CloudCLI-managed runs from global extensions/MCP side effects.
 * Used by `list/pi/pi-models.provider.ts`, `list/pi/pi-runtime.ts`, and `list/pi/pi.provider.ts`.
 */
export async function preparePiAgent() {
  const source = getPiAgentSourceDir();
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    // Pi locks the real path of auth.json for serialized native credential refresh.
    if (existsSync(path.join(source, 'auth.json'))) {
      await symlink(path.join(source, 'auth.json'), path.join(directory, 'auth.json'));
    }
    for (const file of ['models.json', 'models-store.json']) {
      if (existsSync(path.join(source, file))) {
        await copyFile(path.join(source, file), path.join(directory, file));
      }
    }
    const defaultModelId = await readPiDefaultModel(source);
    const slash = defaultModelId ? defaultModelId.indexOf('/') : -1;
    const defaultArgs = defaultModelId && slash > 0
      ? ['--provider', defaultModelId.slice(0, slash), '--model', defaultModelId.slice(slash + 1)]
      : [];
    return { directory, defaultModelId, defaultArgs, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Writes a `0o600` private file inside the turn's temporary agent directory so secrets never appear in process env. Used by `list/pi/pi-runtime.ts`. */
export async function writePiTempFile(directory: string, filename: string, content: string): Promise<string> {
  const filePath = path.join(directory, filename);
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

function getPiSessionsRootDir(): string {
  return path.join(path.dirname(getDatabasePath()), 'pi-sessions');
}

/** Keeps native lookup private to one app session and refuses Pi's create-if-missing resume behavior. Used by `list/pi/pi-runtime.ts`. */
export async function piSessionArgs(appId: string, nativeId: string | null) {
  const hash = createHash('sha256').update(appId).digest('hex');
  const directory = path.join(getPiSessionsRootDir(), hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const args = ['--session-dir', directory];
  if (!nativeId) return args;
  const matches = (await readdir(directory)).filter((name) => name.endsWith(`_${nativeId}.jsonl`));
  if (matches.length !== 1) throw new Error('The bound Pi session file is missing or ambiguous.');
  return [...args, '--session', path.join(directory, matches[0])];
}

/**
 * Deletes the native Pi JSONL transcript file matching `providerSessionId` under
 * CloudCLI's private `pi-sessions/` directory and prunes empty session buckets.
 * Used by `list/pi/pi.provider.ts` (`sessions.deleteSessionData`).
 */
export async function deletePiSessionData(providerSessionId: string): Promise<boolean> {
  const normalizedId = providerSessionId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    return false;
  }
  const root = getPiSessionsRootDir();
  if (!existsSync(root)) return false;

  const suffix = `_${normalizedId}.jsonl`;
  let removed = false;
  const buckets = await readdir(root, { withFileTypes: true });
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(root, bucket.name);
    const files = await readdir(bucketDir);
    let bucketModified = false;
    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      await rm(path.join(bucketDir, file), { force: true });
      removed = true;
      bucketModified = true;
    }
    if (bucketModified) {
      const remaining = await readdir(bucketDir);
      if (remaining.length === 0) {
        await rmdir(bucketDir).catch(() => {});
      }
    }
  }
  return removed;
}
