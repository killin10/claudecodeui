import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

type PiSessionHeader = {
  type: 'session';
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  [key: string]: unknown;
};

type PiSessionEntry = {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  message?: { role?: string; [key: string]: unknown };
  [key: string]: unknown;
};

type ParsedPiSessionFile = {
  header: PiSessionHeader;
  entries: PiSessionEntry[];
  leafId: string | null;
};

/** Parses a Pi v3 JSONL session file into its header, tree entries, and active leaf id. Used by `list/pi/*`. */
export async function parsePiSessionFile(filePath: string): Promise<ParsedPiSessionFile> {
  const content = await readFile(filePath, 'utf8');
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
    const entry = JSON.parse(lines[idx]) as PiSessionEntry;
    if (typeof entry.id === 'string' && entry.id) {
      entries.push(entry);
      leafId = entry.id;
    }
  }
  return { header, entries, leafId };
}

function extractBranch(entries: PiSessionEntry[], targetLeafId: string | null): PiSessionEntry[] {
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

/**
 * Extracts ordered user message entry IDs and the active branch tip leaf ID from a Pi JSONL file.
 * Used by `list/pi/pi-runtime.ts` to bind CloudCLI `transcriptAnchorId`s onto persisted messages.
 */
export async function findPiEntryIdsForActiveBranch(filePath: string): Promise<{
  userEntryIds: string[];
  leafEntryId: string | null;
}> {
  const { entries, leafId } = await parsePiSessionFile(filePath);
  const branch = extractBranch(entries, leafId);
  const userEntryIds = branch
    .filter((entry) => entry.type === 'message' && entry.message?.role === 'user')
    .map((entry) => entry.id);
  return { userEntryIds, leafEntryId: leafId };
}

/**
 * Creates a new Pi v3 branched session JSONL file containing the ancestor chain up to `upToEntryId`
 * (or the current branch leaf when omitted), matching Pi 1.7.0 `SessionManager.createBranchedSession`.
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
  const branch = extractBranch(entries, targetLeafId);
  if (input.upToEntryId && branch.length === 0) {
    throw new AppError(`Pi entry "${input.upToEntryId}" was not found in this session.`, {
      code: 'INVALID_ANCHOR',
      statusCode: 409,
    });
  }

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
 * Atomically updates the `cwd` field in a Pi JSONL session header when migrating a Personal Agent workspace.
 * Used by `list/pi/pi-assistant.provider.ts`.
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
