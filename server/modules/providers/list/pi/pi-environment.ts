import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { getDatabasePath } from '@/modules/database/index.js';

const execFileAsync = promisify(execFile);

const AUTH_CHECK_CACHE_TTL_MS = 60_000;
const cachedOauthChecks = new Map<string, { key: string; expiresAt: number; ready: boolean }>();

/** CLI flags that fully isolate ephemeral Pi RPC runs (catalog probe, headless draft, side questions). Used by `list/pi/*`. */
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
 * CLI flags for Pi interactive coding chats and Personal Agent turns: trusts workspace
 * skills/prompts/MCP (`--approve`) while `-ne` blocks arbitrary project extensions so only
 * CloudCLI's explicit extension runs.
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
 * Resolves Pi's real configured agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`)
 * and default model CLI arguments directly without cloning or symlinking user files.
 * Used by `list/pi/*`.
 */
async function readPiDefaultThinkingLevel(sourceDir = getPiAgentSourceDir()): Promise<string | null> {
  const settingsPath = path.join(sourceDir, 'settings.json');
  if (!existsSync(settingsPath)) return null;
  try {
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    const level = typeof settings.defaultThinkingLevel === 'string' ? settings.defaultThinkingLevel.trim().toLowerCase() : '';
    return level || null;
  } catch {
    return null;
  }
}

export async function resolvePiAgentConfig(sourceDir = getPiAgentSourceDir()): Promise<{
  agentDir: string;
  defaultModelId: string | null;
  defaultArgs: string[];
  defaultThinkingLevel?: string;
}> {
  const [defaultModelId, defaultThinkingLevel] = await Promise.all([
    readPiDefaultModel(sourceDir),
    readPiDefaultThinkingLevel(sourceDir),
  ]);
  const slash = defaultModelId ? defaultModelId.indexOf('/') : -1;
  const defaultArgs = defaultModelId && slash > 0
    ? ['--provider', defaultModelId.slice(0, slash), '--model', defaultModelId.slice(slash + 1)]
    : [];
  return {
    agentDir: sourceDir,
    defaultModelId,
    defaultArgs,
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  };
}

/**
 * Creates a lightweight ephemeral scratch directory solely for per-turn files
 * (`turn-scope.json`, `system-prompt.md`) so turn secrets never land inside `~/.pi/agent`.
 * Used by `list/pi/pi-runtime.ts`.
 */
export async function createPiTurnScratchDir(): Promise<{
  directory: string;
  cleanup: () => Promise<void>;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-turn-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  return { directory, cleanup };
}

/** Reports whether user or workspace Pi MCP config files exist so runs only load MCP extensions when configured. Used by `list/pi/pi-runtime.ts`. */
export function hasPiMcpConfig(projectPath: string, sourceDir = getPiAgentSourceDir()): boolean {
  return existsSync(path.join(sourceDir, 'mcp.json')) || hasPiProjectMcpConfig(projectPath);
}

function hasPiProjectMcpConfig(projectPath: string): boolean {
  return existsSync(path.join(projectPath, '.pi', 'mcp.json'));
}

/** Standard provider API-key / bearer-token environment variables recognized by Pi 1.8.0 (`docs/providers.md`). */
const PI_PROVIDER_API_KEY_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'CEREBRAS_API_KEY',
  'FIREWORKS_API_KEY',
  'TOGETHER_API_KEY',
  'NVIDIA_API_KEY',
  'AI_GATEWAY_API_KEY',
  'ZAI_API_KEY',
  'ZAI_CODING_CN_API_KEY',
  'OPENCODE_API_KEY',
  'RADIUS_API_KEY',
  'TYPESAFE_API_KEY',
  'HF_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'BASETEN_API_KEY',
  'KIMI_API_KEY',
  'META_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY',
  'MOONSHOT_API_KEY',
  'ANT_LING_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  'XIAOMI_API_KEY',
  'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'CLOUDFLARE_API_KEY',
  'GOOGLE_CLOUD_API_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
] as const;

function hasPiEnvApiKey(env: NodeJS.ProcessEnv): boolean {
  return PI_PROVIDER_API_KEY_ENV_VARS.some((name) => {
    const value = env[name];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

async function verifyPiOauthCredential(provider: string, authFilePath: string): Promise<boolean | null> {
  let cacheKey: string | null = null;
  try {
    const info = await stat(authFilePath);
    cacheKey = `${authFilePath}:${info.size}:${info.mtimeMs}`;
    const cached = cachedOauthChecks.get(provider);
    if (cached && cached.key === cacheKey && cached.expiresAt > Date.now()) {
      return cached.ready;
    }
    const { stdout } = await execFileAsync(
      'pi',
      ['auth', 'check', '--provider', provider, '--json', '--no-refresh'],
      { timeout: 3_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as { status?: unknown };
    const ready = parsed.status === 'ready';
    cachedOauthChecks.set(provider, { key: cacheKey, expiresAt: Date.now() + AUTH_CHECK_CACHE_TTL_MS, ready });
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
          if (cacheKey) {
            cachedOauthChecks.set(provider, {
              key: cacheKey,
              expiresAt: Date.now() + AUTH_CHECK_CACHE_TTL_MS,
              ready: false,
            });
          }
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
 * Inspects Pi's local `auth.json`, `models.json`, and standard provider API-key
 * environment variables without exposing credentials to report real readiness in
 * Settings → Agents. For OAuth credentials, verifies token readiness via
 * `pi auth check --json --no-refresh` (cached 60s).
 * Used by `list/pi/pi.provider.ts`.
 */
export async function readPiAuthStatus(
  sourceDir = getPiAgentSourceDir(),
  options: { verifyOauth?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{
  authenticated: boolean;
  method: string | null;
}> {
  const defaultModel = await readPiDefaultModel(sourceDir);
  const defaultProvider = defaultModel ? defaultModel.slice(0, defaultModel.indexOf('/')) : null;
  let failedOauthMethod: string | null = null;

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
        const orderedEntries = preferred
          ? [preferred, ...entries.filter(([key]) => key !== defaultProvider)]
          : entries;
        for (const [chosenProvider, chosenRaw] of orderedEntries) {
          const chosen = chosenRaw as Record<string, unknown>;
          const method = typeof chosen.type === 'string' && chosen.type.trim() ? chosen.type.trim() : 'api_key';
          if (method === 'oauth' && options.verifyOauth !== false && sourceDir === getPiAgentSourceDir()) {
            const verified = await verifyPiOauthCredential(chosenProvider, authPath);
            if (verified === false) {
              failedOauthMethod ??= method;
              continue;
            }
          }
          return { authenticated: true, method };
        }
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

  if (hasPiEnvApiKey(options.env ?? process.env)) {
    return { authenticated: true, method: 'api_key' };
  }

  return { authenticated: false, method: failedOauthMethod };
}

/** Writes a `0o600` private file inside the turn's temporary scratch directory so secrets never appear in process env or `~/.pi/agent`. Used by `list/pi/pi-runtime.ts`. */
export async function writePiTempFile(directory: string, filename: string, content: string): Promise<string> {
  const filePath = path.join(directory, filename);
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

function getPiManagedSessionsRootDir(): string {
  return path.join(path.dirname(getDatabasePath()), 'pi-sessions');
}

/** Resolves Pi's native session storage root (`~/.pi/agent/sessions`). Used by `list/pi/*` and `sessions-watcher.service.ts`. */
export function getPiNativeSessionsRootDir(sourceDir = getPiAgentSourceDir()): string {
  return path.join(path.resolve(sourceDir), 'sessions');
}

/**
 * Computes Pi's native per-project session directory matching Pi's own `getDefaultSessionDirPath`
 * (`~/.pi/agent/sessions/--<encoded-cwd>--`). Used by `list/pi/*`.
 */
export function getPiNativeSessionDir(projectPath: string, sourceDir = getPiAgentSourceDir()): string {
  const resolvedCwd = path.resolve(projectPath);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return path.join(getPiNativeSessionsRootDir(sourceDir), safePath);
}

function isWithinRoot(rootDir: string, candidatePath: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(candidatePath);
  const rel = path.relative(root, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSafePiSessionFile(filePath: string, nativeId: string): boolean {
  const resolved = path.resolve(filePath);
  const insideAllowedRoot = isWithinRoot(getPiNativeSessionsRootDir(), resolved)
    || isWithinRoot(getPiManagedSessionsRootDir(), resolved);
  return insideAllowedRoot
    && path.basename(resolved).endsWith(`_${nativeId}.jsonl`)
    && existsSync(resolved);
}

async function findSingleMatchInDir(directory: string, suffix: string): Promise<string | null> {
  if (!existsSync(directory)) return null;
  const matches = (await readdir(directory)).filter((name) => name.endsWith(suffix));
  return matches.length === 1 ? path.join(directory, matches[0]) : null;
}

/**
 * Resolves the exact Pi JSONL file for `(appId, nativeId)`, checking validated stored path,
 * Pi's native project session directory, legacy/assistant managed bucket, and cross-directory lookup.
 * Used by `list/pi/*`.
 */
export async function resolvePiSessionFile(
  appId: string,
  nativeId: string,
  storedJsonlPath?: string | null,
  projectPath?: string | null,
): Promise<string> {
  const normalizedId = nativeId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    throw new Error('The bound Pi session file is missing or ambiguous.');
  }
  if (storedJsonlPath && isSafePiSessionFile(storedJsonlPath, normalizedId)) {
    return path.resolve(storedJsonlPath);
  }
  const suffix = `_${normalizedId}.jsonl`;
  if (projectPath) {
    const nativeMatch = await findSingleMatchInDir(getPiNativeSessionDir(projectPath), suffix);
    if (nativeMatch) return nativeMatch;
  }
  const hash = createHash('sha256').update(appId).digest('hex');
  const managedMatch = await findSingleMatchInDir(path.join(getPiManagedSessionsRootDir(), hash), suffix);
  if (managedMatch) return managedMatch;

  const discovered = await findPiSessionFileByNativeId(normalizedId);
  if (discovered) return discovered;
  throw new Error('The bound Pi session file is missing or ambiguous.');
}

/**
 * Computes Pi CLI `--session-dir` / `--session` flags. Ordinary coding chats use Pi's native
 * `~/.pi/agent/sessions/--<cwd>--` directory for seamless CLI/UI handoff; Personal Agent runs
 * stay isolated under CloudCLI's private `pi-sessions/` root.
 * Used by `list/pi/pi-runtime.ts`.
 */
export async function piSessionArgs(
  appId: string,
  nativeId: string | null,
  options: { storedJsonlPath?: string | null; projectPath?: string | null; isAssistant?: boolean } = {},
) {
  if (nativeId) {
    const file = await resolvePiSessionFile(appId, nativeId, options.storedJsonlPath, options.projectPath);
    return ['--session-dir', path.dirname(file), '--session', file];
  }
  if (!options.isAssistant && options.projectPath) {
    const nativeDir = getPiNativeSessionDir(options.projectPath);
    await mkdir(nativeDir, { recursive: true, mode: 0o700 });
    return ['--session-dir', nativeDir];
  }
  const hash = createHash('sha256').update(appId).digest('hex');
  const directory = path.join(getPiManagedSessionsRootDir(), hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return ['--session-dir', directory];
}

/** Resolves or creates the target directory for a forked/rewound Pi JSONL file. Used by `list/pi/pi-fork.provider.ts`. */
export async function resolvePiBranchTargetDir(
  projectPath?: string | null,
  fallbackKey?: string,
  options: { isAssistant?: boolean; appSessionId?: string } = {},
): Promise<string> {
  if (!options.isAssistant && projectPath && path.isAbsolute(projectPath)) {
    const nativeDir = getPiNativeSessionDir(projectPath);
    await mkdir(nativeDir, { recursive: true, mode: 0o700 });
    return nativeDir;
  }
  const bucketKey = (options.isAssistant && options.appSessionId) ? options.appSessionId : (fallbackKey || 'branch');
  const hash = createHash('sha256').update(bucketKey).digest('hex');
  const targetDir = path.join(getPiManagedSessionsRootDir(), hash);
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  return targetDir;
}

/**
 * Synchronously checks whether a Pi native session JSONL file still exists in either
 * CloudCLI's private assistant buckets or Pi's native session directory.
 * Used by `assistant-directory.service.ts`.
 */
export function piHistoryExists(providerSessionId: string): boolean {
  const normalizedId = providerSessionId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    return false;
  }
  const suffix = `_${normalizedId}.jsonl`;
  let encounteredUnexpectedError = false;
  for (const root of [getPiManagedSessionsRootDir(), getPiNativeSessionsRootDir()]) {
    if (!existsSync(root)) continue;
    try {
      const buckets = readdirSync(root, { withFileTypes: true });
      for (const bucket of buckets) {
        if (!bucket.isDirectory()) continue;
        try {
          const files = readdirSync(path.join(root, bucket.name));
          if (files.some((file) => file.endsWith(suffix))) {
            return true;
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            encounteredUnexpectedError = true;
          }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        encounteredUnexpectedError = true;
      }
    }
  }
  // Never trigger destructive session rotation when an unexpected I/O or permission error prevented scanning.
  return encounteredUnexpectedError;
}

/** Locates a Pi session JSONL file across native `~/.pi/agent/sessions` and CloudCLI's private buckets by native id. Used by `list/pi/*`. */
export async function findPiSessionFileByNativeId(providerSessionId: string): Promise<string | null> {
  const normalizedId = providerSessionId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    return null;
  }
  const suffix = `_${normalizedId}.jsonl`;
  for (const root of [getPiNativeSessionsRootDir(), getPiManagedSessionsRootDir()]) {
    if (!existsSync(root)) continue;
    const buckets = await readdir(root, { withFileTypes: true });
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const bucketDir = path.join(root, bucket.name);
      const files = await readdir(bucketDir);
      const match = files.find((file) => file.endsWith(suffix));
      if (match) return path.join(bucketDir, match);
    }
  }
  return null;
}

/**
 * Deletes the Pi JSONL transcript file matching `providerSessionId` across native
 * `~/.pi/agent/sessions` and CloudCLI's private `pi-sessions/` directories, pruning empty buckets.
 * Used by `list/pi/pi.provider.ts` (`sessions.deleteSessionData`).
 */
export async function deletePiSessionData(providerSessionId: string): Promise<boolean> {
  const normalizedId = providerSessionId.trim();
  if (!normalizedId || /[/\\]/.test(normalizedId) || normalizedId.includes('..')) {
    return false;
  }
  const suffix = `_${normalizedId}.jsonl`;
  let removed = false;
  const managedRoot = path.resolve(getPiManagedSessionsRootDir());
  for (const root of [getPiNativeSessionsRootDir(), managedRoot]) {
    if (!existsSync(root)) continue;
    const isManaged = path.resolve(root) === managedRoot;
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
      if (bucketModified && isManaged) {
        const remaining = await readdir(bucketDir);
        if (remaining.length === 0) {
          await rmdir(bucketDir).catch(() => {});
        }
      }
    }
  }
  return removed;
}
