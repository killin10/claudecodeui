import fsSync, { type Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionExtensionsDb, sessionsDb } from '@/modules/database/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  ProviderTokenUsageFileTail,
  ProviderTokenUsageResult,
} from '@/shared/types.js';
import { AppError, getOpenCodeDatabasePath } from '@/shared/utils.js';

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId: string) => SessionRow | null | undefined;
  getHomeDirectory: () => string;
  getOpenCodeDatabasePath: () => string;
  fileExists: (filePath: string) => boolean;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<ProviderTokenUsageFileTail>;
  getClaudeContextWindow: () => string | undefined;
  getReportedClaudeContextWindow: (providerSessionId: string, appSessionId?: string | null) => number | undefined;
  isProviderSessionSuperseded: (providerSessionId: string, provider: string) => boolean;
  /** Whether the session has earlier parts its context was cleared off. */
  hasClearedContext: (sessionId: string) => boolean;
  /** Lazily resolves an optional provider-owned token-usage reader without creating an ESM import cycle with provider.registry. */
  resolveProviderUsage: (
    provider: string,
  ) => Promise<NonNullable<IProvider['usage']>['getSessionTokenUsage'] | undefined>;
};

/**
 * Both JSONL usage readers below only need the newest usage row, which sits at
 * or near the end of the transcript. Reading just this much of the tail keeps
 * a session-open usage lookup O(1) in the transcript's size; the rare tail
 * with no usage row at all falls back to the full read.
 */
const TOKEN_USAGE_TAIL_BYTES = 4 * 1024 * 1024;

const defaultDependencies: ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
  getHomeDirectory: () => os.homedir(),
  getOpenCodeDatabasePath,
  fileExists: (filePath) => fsSync.existsSync(filePath),
  readDirectory: (directoryPath) => fsp.readdir(directoryPath, { withFileTypes: true }),
  readTextFile: (filePath) => fsp.readFile(filePath, 'utf8'),
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // The window almost never starts on a row boundary; dropping everything
      // up to the first newline discards the partial row (and any split
      // multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  getClaudeContextWindow: () => process.env.CONTEXT_WINDOW,
  getReportedClaudeContextWindow: (providerSessionId, appSessionId) =>
    getReportedClaudeContextWindow(providerSessionId, appSessionId),
  isProviderSessionSuperseded: (providerSessionId, provider) =>
    sessionsDb.isProviderSessionSuperseded(providerSessionId, provider),
  hasClearedContext: (sessionId) => sessionsDb.getClearedContextSegments(sessionId).length > 0,
  resolveProviderUsage: async (provider) => {
    const { providerRegistry } = await import('@/modules/providers/provider.registry.js');
    return providerRegistry.resolveProvider(provider).usage?.getSessionTokenUsage;
  },
};

/**
 * Context windows the Claude SDK reported per provider session id.
 *
 * The SDK states the real window of the model that served a turn only in the
 * turn's `result.modelUsage[model].contextWindow`; the transcript records the
 * model id at most, and an id cannot tell a 200K from a 1M variant, nor what a
 * self-hosted model behind ANTHROPIC_BASE_URL allows. Remembering the reported
 * value lets the history-derived usage show the same window the live counter
 * did. Persist changes for history reads after restart.
 */
const reportedClaudeContextWindows = new Map<string, number>();

/** One number per session; the cap only bounds a long-lived server's memory. */
const MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS = 1000;

/**
 * Used by the Claude runtime provider to record the window the SDK reported for
 * a session's turn. Non-positive or non-numeric values are ignored so a build
 * that reports no window never overwrites one that did.
 */
export function rememberClaudeContextWindow(
  providerSessionId: string,
  contextWindow: number,
  appSessionId?: string | null,
): void {
  if (!providerSessionId || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return;
  }

  if (reportedClaudeContextWindows.get(providerSessionId) === contextWindow) return;
  try {
    sessionExtensionsDb.setContextWindow(providerSessionId, contextWindow, {
      provider: 'claude',
      appSessionId,
    });
  } catch (error) {
    console.warn('[Claude] Could not save the session context window:', error);
  }
  // Re-insert so the most recently reported sessions are the last evicted.
  reportedClaudeContextWindows.delete(providerSessionId);
  reportedClaudeContextWindows.set(providerSessionId, contextWindow);
  if (reportedClaudeContextWindows.size > MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS) {
    const oldestSessionId = reportedClaudeContextWindows.keys().next().value;
    if (oldestSessionId !== undefined) {
      reportedClaudeContextWindows.delete(oldestSessionId);
    }
  }
}

/**
 * Used by the Claude runtime provider (a resumed run starts from the window its
 * session last reported), the Claude history reader, and this service's usage
 * lookup. Returns undefined when no run has reported a window for the session.
 */
export function getReportedClaudeContextWindow(
  providerSessionId: string | null | undefined,
  appSessionId?: string | null,
): number | undefined {
  if (!providerSessionId && !appSessionId) return undefined;
  const cached = providerSessionId ? reportedClaudeContextWindows.get(providerSessionId) : undefined;
  if (cached && cached > 0) return cached;
  return sessionExtensionsDb.getContextWindow(providerSessionId ?? appSessionId ?? '', {
    provider: 'claude',
    appSessionId,
  });
}

function readUsageNumber(value: unknown): number {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : 0;
}

/**
 * Latest context-window usage from a Claude transcript's already-parsed rows.
 *
 * Exported because the session-messages reader hands the same usage back on
 * every history page, the way the Codex and OpenCode readers do. Without that,
 * a Claude session's counter only moved when the session was reselected, and
 * the store's "this provider reports no usage" path overwrote it with zero.
 *
 * Reads the newest assistant turn only: `input_tokens + cache_read +
 * cache_creation` is that one request's whole prompt, i.e. what the context
 * window currently holds. Summing turns would count the same cached prefix
 * once per turn.
 *
 * The total is the window the SDK reported for the session when there is one,
 * and the CONTEXT_WINDOW setting otherwise.
 */
export function summarizeClaudeTokenUsage(
  entries: AnyRecord[],
  configuredContextWindow: string | undefined = process.env.CONTEXT_WINDOW,
  reportedContextWindow?: number,
): ProviderTokenUsageResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    // A subagent's turns report the subagent's context window, not this
    // conversation's; reading one makes the counter drop to the subagent's
    // number and bounce back on the next main-thread turn.
    if (entry?.isSidechain === true) {
      continue;
    }

    const usage = entry?.type === 'assistant' ? entry.message?.usage : null;
    if (!usage) {
      continue;
    }

    const directInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens);
    const rowCacheReadTokens = readUsageNumber(
      usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens,
    );
    const rowCacheCreationTokens = readUsageNumber(
      usage.cache_creation_input_tokens
        ?? usage.cacheCreationInputTokens
        ?? usage.cacheCreationTokens,
    );
    const rowInputTokens = directInputTokens + rowCacheReadTokens + rowCacheCreationTokens;
    const rowOutputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens);

    // `<synthetic>` rows — interrupts, API errors, "No response requested" —
    // are written with an all-zero usage block rather than none at all. They
    // never carried a prompt, so treating one as the newest turn zeroed a
    // counter that a live event had just set correctly.
    if (rowInputTokens === 0 && rowOutputTokens === 0) {
      continue;
    }

    cacheReadTokens = rowCacheReadTokens;
    cacheCreationTokens = rowCacheCreationTokens;
    inputTokens = rowInputTokens;
    outputTokens = rowOutputTokens;
    break;
  }

  const configured = Number(configuredContextWindow);
  const contextWindow = reportedContextWindow && reportedContextWindow > 0
    ? reportedContextWindow
    : Number.isSafeInteger(configured) && configured > 0 ? configured : 0;
  const cacheTokens = cacheReadTokens + cacheCreationTokens;

  return {
    used: inputTokens + outputTokens,
    ...(inputTokens + outputTokens === 0 ? { contextUnavailable: true } : {}),
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

function emptySessionUsage(): ProviderTokenUsageResult {
  return { used: 0, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } };
}

function parseClaudeUsageEntries(fileContent: string): AnyRecord[] {
  const entries: AnyRecord[] = [];
  for (const line of fileContent.trim().split('\n')) {
    try {
      entries.push(JSON.parse(line) as AnyRecord);
    } catch {
      // Skip malformed lines without discarding usage from earlier messages.
    }
  }
  return entries;
}

function claudeEntriesHaveUsage(entries: AnyRecord[]): boolean {
  return entries.some((entry) => entry?.type === 'assistant' && entry.message?.usage);
}

/**
 * Creates the provider token-usage service used by the provider routes. The
 * provider test suite supplies isolated filesystem and session dependencies so
 * every calculator can be exercised without touching a developer's real data.
 */
export function createProviderTokenUsageService(
  dependencyOverrides: Partial<ProviderTokenUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  return {
    /**
     * Resolves all provider-specific storage details from one app-facing
     * session id, then returns the latest usage snapshot for that provider.
     */
    async getSessionTokenUsage(sessionId: string): Promise<ProviderTokenUsageResult> {
      const session = dependencies.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      // The fallback covers rows whose provider id was never recorded, and for
      // a session discovered from disk the app id *is* its provider id. That
      // stops being true the moment an edit rewinds the conversation off a
      // thread: until the replacement run announces its own id, the fallback
      // would resolve the retired transcript and report the discarded
      // conversation's usage against an empty one. A session whose context was
      // just cleared is in the same place: nothing has run on the new context
      // yet, so it has used nothing.
      if (
        !session.provider_session_id
        && (
          dependencies.isProviderSessionSuperseded(sessionId, session.provider)
          || dependencies.hasClearedContext(sessionId)
        )
      ) {
        return emptySessionUsage();
      }

      // Try the disk-discovery fallback first. Only a miss with no recorded
      // native id or transcript path is expected before the first turn.
      const onMissingNativeSession = (code: string, message: string) => {
        if (!session.provider_session_id && !session.jsonl_path) return emptySessionUsage();
        throw new AppError(message, { code, statusCode: 404 });
      };
      const providerSessionId = session.provider_session_id || sessionId;
      const customUsage = await dependencies.resolveProviderUsage(session.provider);
      if (customUsage) {
        return customUsage({
          session,
          providerSessionId,
          onMissingNativeSession,
          tailBytes: TOKEN_USAGE_TAIL_BYTES,
          getHomeDirectory: dependencies.getHomeDirectory,
          getOpenCodeDatabasePath: dependencies.getOpenCodeDatabasePath,
          fileExists: dependencies.fileExists,
          readDirectory: dependencies.readDirectory,
          readTextFile: dependencies.readTextFile,
          readTextFileTail: dependencies.readTextFileTail,
        });
      }

      if (session.provider === 'cursor') {
        return {
          used: 0,
          total: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
          contextUnavailable: true,
          unsupported: true,
          message: 'Token usage tracking not available for Cursor sessions',
        };
      }

      let sessionFilePath = session.jsonl_path;
      if (!sessionFilePath) {
        if (!session.project_path) {
          return onMissingNativeSession('SESSION_FILE_NOT_FOUND', `Session file for "${sessionId}" was not found.`);
        }

        const encodedProjectPath = session.project_path.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDirectory = path.join(
          dependencies.getHomeDirectory(),
          '.claude',
          'projects',
          encodedProjectPath,
        );
        sessionFilePath = path.join(projectDirectory, `${providerSessionId}.jsonl`);

        const relativePath = path.relative(path.resolve(projectDirectory), path.resolve(sessionFilePath));
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          throw new AppError('Resolved session path is invalid.', {
            code: 'INVALID_SESSION_PATH',
            statusCode: 400,
          });
        }
      }

      if (!dependencies.fileExists(sessionFilePath)) {
        return onMissingNativeSession('SESSION_FILE_NOT_FOUND', `Session file for "${sessionId}" was not found.`);
      }

      const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
      let entries = parseClaudeUsageEntries(tail.content);
      if (!claudeEntriesHaveUsage(entries) && !tail.isComplete) {
        entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
      }
      return summarizeClaudeTokenUsage(
        entries,
        dependencies.getClaudeContextWindow(),
        dependencies.getReportedClaudeContextWindow(providerSessionId, session.session_id),
      );
    },
  };
}

/**
 * Used by the provider routes to serve token usage from only an app session id.
 */
export const providerTokenUsageService = createProviderTokenUsageService();
