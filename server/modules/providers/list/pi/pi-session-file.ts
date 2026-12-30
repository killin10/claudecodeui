import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

/** Pi v3 JSONL header entry (line 1 of every session file). Used by `list/pi/*`. */
export type PiSessionHeader = {
  type: 'session';
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  [key: string]: unknown;
};

/** Single entry on a Pi v3 JSONL session tree. Used by `list/pi/*`. */
export type PiSessionEntry = {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  message?: { role?: string; [key: string]: unknown };
  [key: string]: unknown;
};

/** Parsed Pi v3 JSONL session file with header, tree entries, and active branch tip. Used by `list/pi/*`. */
export type ParsedPiSessionFile = {
  header: PiSessionHeader;
  entries: PiSessionEntry[];
  leafId: string | null;
};

/** Latest token usage snapshot read from a Pi JSONL transcript. Used by `provider-token-usage.service.ts` and `list/pi/pi-sessions.provider.ts`. */
export type PiTokenUsageSnapshot = {
  used: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheTokens: number;
  breakdown: { input: number; output: number };
  model?: string;
  /** Cumulative session cost in USD accumulated across valid assistant turns on the active branch. */
  cost?: number;
  /** True when the active branch or transcript tail ends at a `compaction` boundary with no subsequent assistant turn yet. */
  compacted?: boolean;
};

/** Parses a Pi v3 JSONL session file into its header, tree entries, and active leaf id, skipping malformed trailing lines. Used by `list/pi/*`. */
export async function parsePiSessionFile(filePath: string, onIncomplete?: () => void): Promise<ParsedPiSessionFile> {
  const content = await readFile(filePath, 'utf8');
  return parsePiSessionContent(content, onIncomplete);
}

/** Parses Pi v3 JSONL text into header, entries, and active leaf id. Used by `list/pi/*`. */
export function parsePiSessionContent(content: string, onIncomplete?: () => void): ParsedPiSessionFile {
  const lines = content.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    throw new Error('Pi session file is empty.');
  }
  const header = JSON.parse(lines[0]) as PiSessionHeader;
  if (header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('Invalid Pi session file header.');
  }
  const entries: PiSessionEntry[] = [];
  let leafId: string | null = null;
  for (let idx = 1; idx < lines.length; idx++) {
    try {
      const entry = JSON.parse(lines[idx]) as PiSessionEntry;
      if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id) {
        entries.push(entry);
        leafId = entry.id;
      }
    } catch {
      onIncomplete?.();
      // Ignore a partially flushed trailing line while an external Pi process is mid-write.
    }
  }
  return { header, entries, leafId };
}

/** Walks the active `parentId` ancestor chain from `targetLeafId` (or file leaf) to root in chronological order. Used by `list/pi/*`. */
export function extractPiActiveBranch(
  entries: PiSessionEntry[],
  targetLeafId: string | null,
): PiSessionEntry[] {
  if (!targetLeafId) return [];
  const byId = new Map<string, PiSessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  const branch: PiSessionEntry[] = [];
  const visited = new Set<string>();
  let cursor: string | null = targetLeafId;
  while (cursor) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const current = byId.get(cursor);
    if (!current) break;
    branch.push(current);
    cursor = current.parentId ?? null;
  }
  return branch.reverse();
}

function extractPiEntryModel(entry: PiSessionEntry): string | undefined {
  if (entry.type === 'model_change') {
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
    const modelId = typeof entry.modelId === 'string' ? entry.modelId.trim() : '';
    return provider && modelId ? `${provider}/${modelId}` : undefined;
  }
  if (entry.type === 'message' && entry.message?.role === 'assistant') {
    const provider = typeof entry.message.provider === 'string' ? entry.message.provider.trim() : '';
    const modelId = typeof entry.message.model === 'string' ? entry.message.model.trim() : '';
    return provider && modelId ? `${provider}/${modelId}` : modelId || undefined;
  }
  return undefined;
}

function extractEntryCostUsd(entry: PiSessionEntry): number | undefined {
  if (entry.type !== 'message' || entry.message?.role !== 'assistant') return undefined;
  const stopReason = typeof entry.message.stopReason === 'string' ? entry.message.stopReason : '';
  if (stopReason === 'aborted' || stopReason === 'error') return undefined;
  const usage = entry.message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return undefined;
  const rawCost = usage.cost;
  if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) {
    return rawCost;
  }
  if (rawCost && typeof rawCost === 'object' && !Array.isArray(rawCost)) {
    const total = (rawCost as Record<string, unknown>).total;
    if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
      return total;
    }
  }
  return undefined;
}

function sumBranchCostUsd(branch: PiSessionEntry[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const entry of branch) {
    const cost = extractEntryCostUsd(entry);
    if (cost !== undefined) {
      total += cost;
      seen = true;
    }
  }
  return seen ? total : undefined;
}

function createCompactedUsageSnapshot(model?: string, cost?: number): PiTokenUsageSnapshot {
  return {
    used: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: { input: 0, output: 0 },
    compacted: true,
    ...(model ? { model } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function extractUsageFromPiEntry(entry: PiSessionEntry): PiTokenUsageSnapshot | null {
  if (entry.type !== 'message' || entry.message?.role !== 'assistant') return null;
  // Match Pi 1.8.0 compaction semantics: aborted/error assistant turns do not reflect active context usage.
  const stopReason = typeof entry.message.stopReason === 'string' ? entry.message.stopReason : '';
  if (stopReason === 'aborted' || stopReason === 'error') return null;
  const usage = entry.message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return null;
  const input = typeof usage.input === 'number' ? usage.input : 0;
  const output = typeof usage.output === 'number' ? usage.output : 0;
  const cacheRead = typeof usage.cacheRead === 'number' ? usage.cacheRead : 0;
  const cacheWrite = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0;
  const totalTokens = typeof usage.totalTokens === 'number'
    ? usage.totalTokens
    : input + output + cacheRead + cacheWrite;
  if (totalTokens <= 0) return null;
  const model = extractPiEntryModel(entry);
  return {
    used: totalTokens,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    cacheTokens: cacheRead + cacheWrite,
    breakdown: { input, output },
    ...(model ? { model } : {}),
  };
}

/**
 * Reads the latest assistant token usage snapshot along an active Pi `parentId` branch so
 * `/tree` branch switches never leak abandoned-branch usage. Returns an explicit `compacted: true`
 * snapshot when the newest relevant entry on the branch is a `compaction` boundary.
 * Used by `list/pi/pi-sessions.provider.ts`, `provider-token-usage.service.ts`, and Pi unit tests.
 */
export function findPiTokenUsageInBranch(branch: PiSessionEntry[]): PiTokenUsageSnapshot | null {
  const cumulativeCost = sumBranchCostUsd(branch);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === 'compaction') {
      let model: string | undefined;
      for (let j = i - 1; j >= 0; j--) {
        model = extractPiEntryModel(branch[j]);
        if (model) break;
      }
      return createCompactedUsageSnapshot(model, cumulativeCost);
    }
    const usage = extractUsageFromPiEntry(entry);
    if (usage) {
      return cumulativeCost !== undefined ? { ...usage, cost: cumulativeCost } : usage;
    }
  }
  return null;
}

/**
 * Reads the latest assistant usage snapshot from raw Pi JSONL tail text.
 * Stops at a trailing `compaction` boundary and returns an explicit `compacted: true` snapshot
 * so callers do not fall back to stale pre-compaction stored usage or re-read the whole file.
 * Used by `provider-token-usage.service.ts` and Pi unit tests.
 */
export function findPiTokenUsageInText(content: string): PiTokenUsageSnapshot | null {
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || (!line.includes('"usage"') && !line.includes('"compaction"'))) continue;
    try {
      const entry = JSON.parse(line) as PiSessionEntry;
      if (entry.type === 'compaction') {
        let model: string | undefined;
        for (let j = i - 1; j >= 0; j--) {
          const priorLine = lines[j]?.trim();
          if (!priorLine || (!priorLine.includes('"model"') && !priorLine.includes('"model_change"'))) continue;
          try {
            model = extractPiEntryModel(JSON.parse(priorLine) as PiSessionEntry);
            if (model) break;
          } catch {
            // Skip malformed lines.
          }
        }
        return createCompactedUsageSnapshot(model);
      }
      const usage = extractUsageFromPiEntry(entry);
      if (usage) return usage;
    } catch {
      // Skip partial or malformed lines.
    }
  }
  return null;
}

function extractAssistantToolCallIds(entry: PiSessionEntry | undefined): Set<string> {
  const ids = new Set<string>();
  if (!entry || entry.type !== 'message' || entry.message?.role !== 'assistant') return ids;
  const content = entry.message.content;
  if (!Array.isArray(content)) return ids;
  for (const block of content) {
    if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'toolCall') {
      const id = (block as Record<string, unknown>).id;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

/**
 * If an anchor fork stops on an assistant entry containing `toolCall` blocks, extends the branch
 * to include its matching immediately following `toolResult` entries so the forked transcript never
 * leaves dangling tool calls without results.
 */
function extendBranchPastMatchingToolResults(
  entries: PiSessionEntry[],
  leafId: string | null,
  branch: PiSessionEntry[],
): PiSessionEntry[] {
  const tip = branch.at(-1);
  const remaining = extractAssistantToolCallIds(tip);
  if (!tip || remaining.size === 0) return branch;

  const extended = [...branch];
  const fullActiveBranch = extractPiActiveBranch(entries, leafId);
  const tipIndex = fullActiveBranch.findIndex((entry) => entry.id === tip.id);
  if (tipIndex >= 0) {
    const bufferedMeta: PiSessionEntry[] = [];
    for (let i = tipIndex + 1; i < fullActiveBranch.length && remaining.size > 0; i++) {
      const candidate = fullActiveBranch[i];
      if (candidate.type === 'message') {
        const callId = candidate.message?.role === 'toolResult' && typeof candidate.message.toolCallId === 'string'
          ? candidate.message.toolCallId
          : '';
        if (callId && remaining.has(callId)) {
          extended.push(...bufferedMeta, candidate);
          bufferedMeta.length = 0;
          remaining.delete(callId);
          continue;
        }
        break;
      }
      bufferedMeta.push(candidate);
    }
    return extended;
  }

  // Fallback when forking from an older non-active branch: walk direct matching toolResult children.
  let cursor = tip.id;
  while (remaining.size > 0) {
    const child = entries.find(
      (entry) =>
        entry.parentId === cursor
        && entry.type === 'message'
        && entry.message?.role === 'toolResult'
        && typeof entry.message.toolCallId === 'string'
        && remaining.has(entry.message.toolCallId),
    );
    if (!child) break;
    extended.push(child);
    remaining.delete(String(child.message?.toolCallId));
    cursor = child.id;
  }
  return extended;
}

/**
 * Creates a new Pi v3 branched session JSONL file containing the ancestor chain up to `upToEntryId`
 * (or the current branch leaf when omitted), matching Pi `SessionManager.createBranchedSession`.
 * Used by `list/pi/pi-fork.provider.ts`.
 */
export async function createPiBranchedSessionFile(input: {
  sourceFile: string;
  targetDir: string;
  upToEntryId?: string;
  cwd?: string;
}): Promise<{ providerSessionId: string; jsonlPath: string }> {
  const { header, entries, leafId } = await parsePiSessionFile(input.sourceFile);
  const targetLeafId = input.upToEntryId ?? leafId;
  const rawBranch = extractPiActiveBranch(entries, targetLeafId);
  if (input.upToEntryId && rawBranch.length === 0) {
    throw new AppError(`Pi entry "${input.upToEntryId}" was not found in this session.`, {
      code: 'INVALID_ANCHOR',
      statusCode: 409,
    });
  }
  const branch = input.upToEntryId
    ? extendBranchPastMatchingToolResults(entries, leafId, rawBranch)
    : rawBranch;

  const newSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const fileTimestamp = timestamp.replace(/[:.]/g, '-');
  await mkdir(input.targetDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(input.targetDir, `${fileTimestamp}_${newSessionId}.jsonl`);

  const newHeader: PiSessionHeader = {
    type: 'session',
    version: header.version ?? 3,
    id: newSessionId,
    timestamp,
    cwd: input.cwd || header.cwd,
    parentSession: input.sourceFile,
  };

  let parentId: string | null = null;
  const reChained = branch.map((entry) => {
    const next = { ...entry, parentId };
    parentId = entry.id;
    return next;
  });

  const payload = [newHeader, ...reChained].map((row) => JSON.stringify(row)).join('\n') + '\n';
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, payload, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, targetPath);
  } finally {
    await rm(tempPath, { force: true });
  }
  return { providerSessionId: newSessionId, jsonlPath: targetPath };
}

/**
 * Atomically updates the `cwd` field in a Pi JSONL session header when migrating a Roz workspace.
 * Used by `list/pi/pi-roz.provider.ts`.
 */
export async function relocatePiSessionFileCwd(filePath: string, newDirectory: string): Promise<boolean> {
  const content = await readFile(filePath, 'utf8');
  const newline = content.indexOf('\n');
  const firstLine = newline >= 0 ? content.slice(0, newline) : content;
  const rest = newline >= 0 ? content.slice(newline) : '\n';
  const header = JSON.parse(firstLine) as PiSessionHeader;
  if (header.type !== 'session' || typeof header.id !== 'string') return false;

  const updatedHeader = JSON.stringify({ ...header, cwd: newDirectory });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, updatedHeader + rest, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
  return true;
}

/**
 * Appends a native Pi `session_info` entry so a rename performed in CloudCLI is also
 * visible in `pi -r` and external Pi CLI listings.
 * Used by `sessions.service.ts` (`renameSessionById`).
 */
export async function appendPiSessionName(filePath: string, name: string): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const parsed = await parsePiSessionFile(filePath);
  const entry = {
    type: 'session_info',
    id: randomUUID().slice(0, 8),
    parentId: parsed.leafId,
    timestamp: new Date().toISOString(),
    name: trimmed,
  };
  await appendFile(filePath, JSON.stringify(entry) + '\n', 'utf8');
  return true;
}
