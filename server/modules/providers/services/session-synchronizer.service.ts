import path from 'node:path';
import fs from 'node:fs/promises';

import { scanStateDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { codexRolloutPaths, type LLMProvider } from '@/shared/index.js';

type SessionSynchronizeResult = {
  processedByProvider: Record<LLMProvider, number>;
  /** Indexed sessions dropped because their transcript file no longer exists. */
  prunedOrphans: number;
  failures: string[];
};

type ScanSource = 'startup' | 'list-refresh';

// Only ENOENT is evidence of absence. In particular, keep the row on access
// errors, resource exhaustion, dangling symlinks or an unexpected directory.
async function probe(target: string): Promise<'file' | 'missing' | 'unknown'> {
  try {
    return (await fs.lstat(target)).isFile() ? 'file' : 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown';
  }
}

async function pruneOrphanedSessions(source: ScanSource): Promise<number> {
  const deleted: Array<{ sessionId: string; provider: string }> = [];
  try {
    for (const { session_id: sessionId, provider, jsonl_path: file } of sessionsDb.getSessionsWithTranscriptPath()) {
      if (await probe(file) !== 'missing') continue;
      const candidates = provider === 'codex' ? codexRolloutPaths(file) : [file];

      const sibling = candidates.find(candidate => candidate !== file);
      if (sibling) {
        const state = await probe(sibling);
        if (state === 'file') sessionsDb.replaceTranscriptPath(sessionId, file, sibling);
        if (state !== 'missing') continue;
      }

      // The two ENOENTs may straddle a resume. Verify both names in one
      // fresh directory listing, which also confirms the parent is accessible.
      const entries = await fs.readdir(path.dirname(file), { withFileTypes: true }).catch(() => null);
      if (!entries) continue;
      const found = entries.find(entry => candidates.some(candidate => entry.name === path.basename(candidate)));
      if (found) {
        if (sibling && found.isFile() && found.name === path.basename(sibling)) {
          sessionsDb.replaceTranscriptPath(sessionId, file, sibling);
        }
        continue;
      }
      if (sessionsDb.deleteSessionIfTranscriptUnchanged(sessionId, file)) {
        deleted.push({ sessionId, provider });
      }
    }
  } finally {
    // Even if a later row fails, report the deletes already committed.
    if (deleted.length) {
      // JSON avoids console inspection truncating large batches of ids.
      console.warn('[Sessions] Pruned orphaned sessions', JSON.stringify({
        timestamp: new Date().toISOString(), source, count: deleted.length, sessions: deleted,
      }));
    }
  }
  return deleted.length;
}

/**
 * The scan that every `synchronizeSessions()` caller shares while it runs.
 *
 * Opening the UI fires `/api/projects` and `/api/projects/archived` at once,
 * and each used to start its own full provider scan from the same
 * `last_scanned_at` cursor: identical work over identical transcripts,
 * contending for the same synchronous SQLite writes and doubling how long the
 * sidebar sits on its loading screen. Callers that arrive while a scan is
 * already running now await that scan instead of starting another.
 */
let inFlightSynchronization: Promise<SessionSynchronizeResult> | null = null;

/**
 * Runs all provider synchronizers and updates scan_state.last_scanned_at.
 */
async function runSessionSynchronization(source: ScanSource): Promise<SessionSynchronizeResult> {
  const lastScanAt = scanStateDb.getLastScannedAt();
  const scanBoundary = new Date();
  const processedByProvider: Record<LLMProvider, number> = {
    claude: 0,
    codex: 0,
    cursor: 0,
    opencode: 0,
    antigravity: 0,
    pi: 0,
  };
  const failures: string[] = [];

  const results = await Promise.allSettled(
    providerRegistry.listProviders().map(async (provider) => ({
      provider: provider.id,
      processed: await provider.sessionSynchronizer.synchronize(lastScanAt ?? undefined),
    }))
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      processedByProvider[result.value.provider] = result.value.processed;
      continue;
    }

    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    failures.push(reason);
  }

  // Pruning is skipped after a partial sync: a provider that just failed may
  // not have re-indexed transcripts it would otherwise have re-created.
  const prunedOrphans = failures.length === 0 ? await pruneOrphanedSessions(source) : 0;

  if (failures.length === 0) {
    scanStateDb.updateLastScannedAt(scanBoundary);
  } else {
    console.warn(
      `[Sessions] Skipping scan_state cursor advance because ${failures.length} provider sync(s) failed.`,
    );
  }

  return {
    processedByProvider,
    prunedOrphans,
    failures,
  };
}

/**
 * Watchers and project lists share provider scans and indexed-session lifecycle operations.
 */
export const sessionSynchronizerService = {
  /**
   * Scans every provider for new or changed sessions, coalescing concurrent
   * callers onto a single scan.
   */
  async synchronizeSessions(source: ScanSource = 'list-refresh'): Promise<SessionSynchronizeResult> {
    if (inFlightSynchronization) {
      return inFlightSynchronization;
    }

    inFlightSynchronization = runSessionSynchronization(source).finally(() => {
      inFlightSynchronization = null;
    });

    return inFlightSynchronization;
  },

  /**
   * Indexes one provider artifact file without running a full provider rescan.
   */
  async synchronizeProviderFile(
    provider: LLMProvider,
    filePath: string
  ): Promise<{ provider: LLMProvider; indexed: boolean; sessionIds: string[] }> {
    const resolvedProvider = providerRegistry.resolveProvider(provider);
    const changed = await resolvedProvider.sessionSynchronizer.synchronizeFile(filePath);
    const sessionIds = typeof changed === 'string' ? [changed] : changed ?? [];
    return {
      provider,
      indexed: sessionIds.length > 0,
      sessionIds,
    };
  },
};
