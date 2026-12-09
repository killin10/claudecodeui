import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { getDatabasePath } from '@/modules/database/index.js';

const execFileAsync = promisify(execFile);

const AUTH_CHECK_CACHE_TTL_MS = 60_000;
let cachedOauthCheck: { key: string; expiresAt: number; ready: boolean } | null = null;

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

/**
 * CLI flags for ordinary Pi coding chats: trusts workspace skills/prompts/MCP (`--approve`)
 * while `-ne` blocks arbitrary project extensions so only CloudCLI's explicit extension runs.
 * Used by `list/pi/*`.
 */
export const PI_CHAT_BASE_FLAGS = [
  '--offline',
  '--approve',
  '-ne',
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
 * Used by `list/pi/*`.
 */
export async function preparePiAgent(options: { includeUserResources?: boolean } = {}) {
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
    if (options.includeUserResources) {
      for (const dirName of ['skills', 'prompts']) {
        const target = path.join(source, dirName);
        if (existsSync(target)) {
          await symlink(target, path.join(directory, dirName));
        }
      }
      const userMcp = path.join(source, 'mcp.json');
      if (existsSync(userMcp)) {
        await symlink(userMcp, path.join(directory, 'mcp.json'));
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

/** Reports whether user or workspace Pi MCP config files exist so ordinary chats only load MCP when configured. Used by `list/pi/pi-runtime.ts`. */
export function hasPiMcpConfig(projectPath: string, sourceDir = getPiAgentSourceDir()): boolean {
  return existsSync(path.join(sourceDir, 'mcp.json')) || hasPiProjectMcpConfig(projectPath);
}

/** Reports whether the current workspace defines a project `.pi/mcp.json` file. Used by `list/pi/pi-runtime.ts`. */
export function hasPiProjectMcpConfig(projectPath: string): boolean {
  return existsSync(path.join(projectPath, '.pi', 'mcp.json'));
}

async function verifyPiOauthCredential(provider: string, authFilePath: string): Promise<boolean | null> {
  try {
    const info = await stat(authFilePath);
    const cacheKey = `${provider}:${info.size}:${info.mtimeMs}`;
    if (cachedOauthCheck && cachedOauthCheck.key === cacheKey && cachedOauthCheck.expiresAt > Date.now()) {
      return cachedOauthCheck.ready;
    }
    const { stdout } = await execFileAsync(
      'pi',
      ['auth', 'check', '--provider', provider, '--json', '--no-refresh'],
      { timeout: 3_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as { status?: unknown };
    const ready = parsed.status === 'ready';
    cachedOauthCheck = { key: cacheKey, expiresAt: Date.now() + AUTH_CHECK_CACHE_TTL_MS, ready };
    return ready;
  } catch (error) {
    // `pi auth check` exits 1/2 with JSON on stdout for `not_ready`/`invalid`.
    const stdout = typeof (error as { stdout?: unknown })?.stdout === 'string'
      ? (error as { stdout: string }).stdout
      : '';
    if (stdout.trim()) {
      try {
        const parsed = JSON.parse(stdout) as { status?: unknown };
        if (parsed.status === 'not_ready' || parsed.status === 'invalid') {
          return false;
        }
      } catch {
        // Ignore non-JSON failure output.
      }
    }
    return null;
  }
}

/**
 * Inspects Pi's local `auth.json` and `models.json` without exposing credentials
 * to report real readiness in Settings → Agents. For OAuth credentials, verifies
 * token readiness via `pi auth check --json --no-refresh` (cached 60s).
 * Used by `list/pi/pi.provider.ts`.
 */
export async function readPiAuthStatus(
  sourceDir = getPiAgentSourceDir(),
  options: { verifyOauth?: boolean } = {},
): Promise<{
  authenticated: boolean;
  method: string | null;
}> {
  const defaultModel = await readPiDefaultModel(sourceDir);
  const defaultProvider = defaultModel ? defaultModel.slice(0, defaultModel.indexOf('/')) : null;

  const authPath = path.join(sourceDir, 'auth.json');
  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(await readFile(authPath, 'utf8')) as Record<string, unknown>;
      const entries = Object.entries(parsed).filter(([, value]) => {
        if (!value || typeof value !== 'object') return false;
        const record = value as Record<string, unknown>;
        return Boolean(record.key || record.access || record.refresh || record.token);
      });
      if (entries.length > 0) {
        const preferred = defaultProvider ? entries.find(([key]) => key === defaultProvider) : undefined;
        const [chosenProvider, chosenRaw] = preferred ?? entries[0];
        const chosen = chosenRaw as Record<string, unknown>;
        const method = typeof chosen.type === 'string' && chosen.type.trim() ? chosen.type.trim() : 'api_key';
        if (method === 'oauth' && options.verifyOauth !== false && sourceDir === getPiAgentSourceDir()) {
          const verified = await verifyPiOauthCredential(chosenProvider, authPath);
          if (verified !== null) {
            return { authenticated: verified, method };
          }
        }
        return { authenticated: true, method };
      }
    } catch {
      // Fall through to check models.json custom providers.
    }
  }

  const modelsPath = path.join(sourceDir, 'models.json');
  if (existsSync(modelsPath)) {
    try {
      const parsed = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers?: Record<string, unknown> };
      const providers = parsed.providers && typeof parsed.providers === 'object'
        ? Object.values(parsed.providers)
        : [];
      const hasCustomKey = providers.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const record = entry as Record<string, unknown>;
        return typeof record.apiKey === 'string' && record.apiKey.trim().length > 0;
      });
      if (hasCustomKey) {
        return { authenticated: true, method: 'api_key' };
      }
    } catch {
      // Ignore malformed custom models file.
    }
  }

  return { authenticated: false, method: null };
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

function isSafeManagedSessionFile(filePath: string, nativeId: string): boolean {
  const root = path.resolve(getPiSessionsRootDir());
  const resolved = path.resolve(filePath);
  const rel = path.relative(root, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
    && path.basename(resolved).endsWith(`_${nativeId}.jsonl`)
    && existsSync(resolved);
}

/** Resolves the exact private Pi JSONL file for `(appId, nativeId)`, validating any stored fork path. Used by `list/pi/pi-environment.ts` and `list/pi/pi-fork.provider.ts`. */
export async function resolvePiSessionFile(
  appId: string,
  nativeId: string,
  storedJsonlPath?: string | null,
): Promise<string> {
  if (storedJsonlPath && isSafeManagedSessionFile(storedJsonlPath, nativeId)) {
    return path.resolve(storedJsonlPath);
  }
  const hash = createHash('sha256').update(appId).digest('hex');
  const directory = path.join(getPiSessionsRootDir(), hash);
  if (!existsSync(directory)) {
    throw new Error('The bound Pi session file is missing or ambiguous.');
  }
  const matches = (await readdir(directory)).filter((name) => name.endsWith(`_${nativeId}.jsonl`));
  if (matches.length !== 1) throw new Error('The bound Pi session file is missing or ambiguous.');
  return path.join(directory, matches[0]);
}

/** Keeps native lookup private to one app session and refuses Pi's create-if-missing resume behavior. Used by `list/pi/pi-runtime.ts`. */
export async function piSessionArgs(
  appId: string,
  nativeId: string | null,
  storedJsonlPath?: string | null,
) {
  if (nativeId) {
    const file = await resolvePiSessionFile(appId, nativeId, storedJsonlPath);
    return ['--session-dir', path.dirname(file), '--session', file];
  }
  const hash = createHash('sha256').update(appId).digest('hex');
  const directory = path.join(getPiSessionsRootDir(), hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return ['--session-dir', directory];
}

/** Creates an isolated session directory bucket under `pi-sessions/` for a forked or rewound native session. Used by `list/pi/pi-fork.provider.ts`. */
export async function createPiIsolatedBucketDir(key: string): Promise<string> {
  const hash = createHash('sha256').update(key).digest('hex');
  const targetDir = path.join(getPiSessionsRootDir(), hash);
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  return targetDir;
}

/** Locates a Pi native session JSONL file across all managed buckets by its native session id. Used by `list/pi/pi-assistant.provider.ts`. */
export async function findPiSessionFileByNativeId(providerSessionId: string): Promise<string | null> {
  const normalizedId = providerSessionId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    return null;
  }
  const root = getPiSessionsRootDir();
  if (!existsSync(root)) return null;
  const suffix = `_${normalizedId}.jsonl`;
  const buckets = await readdir(root, { withFileTypes: true });
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(root, bucket.name);
    const files = await readdir(bucketDir);
    const match = files.find((file) => file.endsWith(suffix));
    if (match) return path.join(bucketDir, match);
  }
  return null;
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
