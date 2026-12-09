import { sessionsDb } from '@/modules/database/index.js';
import { parseFilesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import {
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';

import { getPiNativeSessionsRootDir } from './pi-environment.js';
import {
  extractPiActiveBranch,
  parsePiSessionFile,
  type PiSessionEntry,
} from './pi-session-file.js';

const DEFAULT_PI_SESSION_NAME = 'Untitled Pi Session';

type ParsedPiSessionMeta = {
  sessionId: string;
  projectPath: string;
  sessionName: string;
  model?: string;
  effort?: string;
  hasConversationContent: boolean;
};

function extractPlainUserText(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent)) return '';
  return rawContent
    .map((block) => {
      const rec = block && typeof block === 'object' ? (block as AnyRecord) : null;
      return rec?.type === 'text' && typeof rec.text === 'string' ? rec.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function cleanPiSummaryText(raw: string): string {
  const unwrapped = raw.startsWith('User request:\n')
    ? raw.slice('User request:\n'.length)
    : raw;
  return parseFilesInputTag(unwrapped).text.trim();
}

function extractBranchMeta(branch: PiSessionEntry[]): {
  namedTitle?: string;
  firstUserText?: string;
  model?: string;
  effort?: string;
  hasConversationContent: boolean;
} {
  let namedTitle: string | undefined;
  let firstUserText: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let hasConversationContent = false;

  for (const entry of branch) {
    if (entry.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim()) {
      namedTitle = entry.name.trim();
      continue;
    }
    if (entry.type === 'model_change') {
      const provider = typeof entry.provider === 'string' ? entry.provider : '';
      const modelId = typeof entry.modelId === 'string' ? entry.modelId : '';
      if (provider && modelId) model = `${provider}/${modelId}`;
      continue;
    }
    if (entry.type === 'thinking_level_change' && typeof entry.thinkingLevel === 'string' && entry.thinkingLevel) {
      effort = entry.thinkingLevel;
      continue;
    }
    if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') {
      continue;
    }
    const msg = entry.message as AnyRecord;
    if (msg.role === 'user') {
      hasConversationContent = true;
      if (!firstUserText) {
        const cleaned = cleanPiSummaryText(extractPlainUserText(msg.content));
        if (cleaned) firstUserText = cleaned;
      }
    } else if (msg.role === 'assistant') {
      hasConversationContent = true;
      const provider = typeof msg.provider === 'string' ? msg.provider : '';
      const modelId = typeof msg.model === 'string' ? msg.model : '';
      if (provider && modelId) model = `${provider}/${modelId}`;
    }
  }

  return { namedTitle, firstUserText, model, effort, hasConversationContent };
}

/**
 * Session indexer for native Pi v3 JSONL transcripts under `~/.pi/agent/sessions`.
 * Discovers externally created CLI sessions, respects superseded edit/clear histories,
 * and keeps DB metadata aligned with files written by either CloudCLI or the `pi` terminal CLI.
 * Used by `list/pi/pi.provider.ts`.
 */
export class PiSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'pi' as const;

  async synchronize(since?: Date): Promise<number> {
    const nativeRoot = getPiNativeSessionsRootDir();
    // On first upgrade from managed-transcript mode, scan_state.last_scanned_at is already
    // populated from other providers; run one full scan when no native Pi rows exist yet.
    const hasIndexedNative = sessionsDb.getAllSessions(null).some(
      (row) => row.provider === 'pi' && Boolean(row.jsonl_path?.startsWith(nativeRoot)),
    );
    const files = await findFilesRecursivelyCreatedAfter(
      nativeRoot,
      '.jsonl',
      hasIndexedNative ? (since ?? null) : null,
    );

    let processed = 0;
    for (const filePath of files) {
      const syncedId = await this.synchronizeFile(filePath);
      if (syncedId) processed += 1;
    }
    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }

    const parsed = await this.parseFileMeta(filePath);
    if (!parsed) {
      return null;
    }

    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);

    // Skip brand-new empty files that haven't recorded any conversation yet unless already tracked.
    if (!existingSession && !parsed.hasConversationContent) {
      return null;
    }

    if (existingSession) {
      if (
        existingSession.custom_name === DEFAULT_PI_SESSION_NAME
        && parsed.sessionName !== DEFAULT_PI_SESSION_NAME
      ) {
        sessionsDb.updateSessionCustomName(existingSession.session_id, parsed.sessionName);
      }
    }

    const timestamps = await readFileTimestamps(filePath);
    const appSessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath,
    );

    const row = sessionsDb.getSessionById(appSessionId);
    if (row) {
      if (!row.model && parsed.model) {
        sessionsDb.setSessionModel(appSessionId, parsed.model);
      }
      if (!row.effort && parsed.effort) {
        sessionsDb.setSessionEffort(appSessionId, parsed.effort);
      }
    }

    return appSessionId;
  }

  private async parseFileMeta(filePath: string): Promise<ParsedPiSessionMeta | null> {
    let parsedFile;
    try {
      parsedFile = await parsePiSessionFile(filePath);
    } catch {
      return null;
    }

    const sessionId = typeof parsedFile.header.id === 'string' ? parsedFile.header.id.trim() : '';
    const projectPath = typeof parsedFile.header.cwd === 'string' ? parsedFile.header.cwd.trim() : '';
    if (!sessionId || !projectPath) {
      return null;
    }

    if (sessionsDb.isProviderSessionSuperseded(sessionId, this.provider)) {
      sessionsDb.recordSupersededTranscriptPath(sessionId, this.provider, filePath);
      return null;
    }

    const branch = extractPiActiveBranch(parsedFile.entries, parsedFile.leafId);
    const meta = extractBranchMeta(branch);

    const existingSession = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId);
    const existingName = existingSession?.custom_name;
    const rawName = existingName && existingName !== DEFAULT_PI_SESSION_NAME
      ? existingName
      : (meta.namedTitle || meta.firstUserText);

    return {
      sessionId,
      projectPath,
      sessionName: normalizeSessionName(rawName, DEFAULT_PI_SESSION_NAME),
      model: meta.model,
      effort: meta.effort,
      hasConversationContent: meta.hasConversationContent || Boolean(meta.namedTitle),
    };
  }
}
