import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { rozSession, sessionExtensionsDb, sessionMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { parseFilesInputTag } from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  ProviderSearchableMessage,
  ProviderSessionRecord,
  ProviderTokenUsageLookupArgs,
  ProviderTokenUsageResult,
} from '@/shared/types.js';
import { createCompactionMessage, createNormalizedMessage, sliceTailPage } from '@/shared/utils.js';

import { resolvePiSessionFile } from './pi-environment.js';
import { lookupPiModelContextWindow } from './pi-models.provider.js';
import {
  extractPiActiveBranch,
  findPiTokenUsageInBranch,
  findPiTokenUsageInText,
  parsePiSessionContent,
  parsePiSessionFile,
  type PiSessionEntry,
  type PiTokenUsageSnapshot,
} from './pi-session-file.js';
import { buildPiToolResult, normalizePiToolStart } from './pi-tools.adapter.js';

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

const LEGACY_ROZ_CONTEXT_PREFIX = 'CloudCLI run context (data):\n';

function stripLegacyRozContextPrefix(text: string): string {
  if (!text.startsWith(LEGACY_ROZ_CONTEXT_PREFIX)) return text;
  const afterPrefix = text.slice(LEGACY_ROZ_CONTEXT_PREFIX.length);
  const separatorIndex = afterPrefix.indexOf('\n\n');
  const jsonCandidate = separatorIndex > 0 ? afterPrefix.slice(0, separatorIndex) : afterPrefix.trim();
  if (!jsonCandidate) return text;
  try {
    const parsed = JSON.parse(jsonCandidate) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return separatorIndex > 0 ? afterPrefix.slice(separatorIndex + 2) : '';
    }
  } catch {
    // Keep untouched when the prefix is not followed by a valid JSON object.
  }
  return text;
}

function stripSanitizedPromptWrapper(text: string): string {
  if (text.startsWith('User request:\n')) {
    const inner = text.slice('User request:\n'.length);
    const trimmed = inner.trimStart();
    if (trimmed.startsWith('!') || trimmed.startsWith('/')) {
      return inner;
    }
  }
  return text;
}

function extractUserMessageParts(rawContent: unknown): {
  text: string;
  images: Array<{ name: string; data: string; mediaType: string }>;
} {
  const images: Array<{ name: string; data: string; mediaType: string }> = [];
  if (typeof rawContent === 'string') {
    return { text: rawContent, images };
  }
  if (!Array.isArray(rawContent)) {
    return { text: '', images };
  }
  const textParts: string[] = [];
  let imageIndex = 0;
  for (const rawBlock of rawContent) {
    const block = asRecord(rawBlock);
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'image' && typeof block.data === 'string' && block.data) {
      imageIndex += 1;
      const mimeType = typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : 'image/png';
      images.push({
        name: `image-${imageIndex}`,
        data: `data:${mimeType};base64,${block.data}`,
        mediaType: mimeType,
      });
    }
  }
  return { text: textParts.join('\n'), images };
}

function formatModelName(message: AnyRecord, currentModel: string | undefined): string | undefined {
  const provider = typeof message.provider === 'string' && message.provider ? message.provider : '';
  const model = typeof message.model === 'string' && message.model ? message.model : '';
  if (provider && model) return `${provider}/${model}`;
  if (model) return model;
  return currentModel;
}

/**
 * Projects a Pi v3 JSONL active branch onto CloudCLI's `NormalizedMessage[]` format.
 * Pairs `toolCall` blocks with subsequent `toolResult` entries and binds native entry ids
 * directly as `transcriptAnchorId` for editing and per-message anchor forking.
 * Used by `fetchPiSessionHistory`.
 */
export function projectPiBranchToMessages(
  sessionId: string,
  branch: PiSessionEntry[],
  options: { isRoz?: boolean } = {},
): NormalizedMessage[] {
  const messages: NormalizedMessage[] = [];
  const toolMessageByCallId = new Map<string, { message: NormalizedMessage; normalizedName: string }>();
  let currentModel: string | undefined;

  for (const entry of branch) {
    const timestamp = typeof entry.timestamp === 'string' && entry.timestamp
      ? entry.timestamp
      : new Date().toISOString();

    if (entry.type === 'model_change') {
      const provider = typeof entry.provider === 'string' ? entry.provider : '';
      const modelId = typeof entry.modelId === 'string' ? entry.modelId : '';
      if (provider && modelId) currentModel = `${provider}/${modelId}`;
      continue;
    }

    if (entry.type === 'compaction') {
      const summary = typeof entry.summary === 'string' && entry.summary.trim() ? entry.summary.trim() : undefined;
      const preTokens = typeof entry.tokensBefore === 'number' && Number.isFinite(entry.tokensBefore)
        ? entry.tokensBefore
        : undefined;
      const postTokens = typeof entry.estimatedTokensAfter === 'number' && Number.isFinite(entry.estimatedTokensAfter)
        ? entry.estimatedTokensAfter
        : undefined;
      const compactId = `pi-compaction:${entry.id}`;
      messages.push(createCompactionMessage({
        provider: 'pi',
        sessionId,
        id: compactId,
        timestamp,
        compact: {
          phase: 'done',
          ...(preTokens !== undefined ? { preTokens } : {}),
          ...(postTokens !== undefined ? { postTokens } : {}),
        },
      }));
      if (summary) {
        messages.push(createNormalizedMessage({
          id: `${compactId}:summary`,
          sessionId,
          provider: 'pi',
          kind: 'text',
          role: 'assistant',
          timestamp,
          content: summary,
          isCompactSummary: true,
        }));
      }
      continue;
    }

    if (entry.type === 'branch_summary') {
      const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
      if (summary) {
        messages.push(createNormalizedMessage({
          provider: 'pi',
          sessionId,
          id: `pi-branch:${entry.id}`,
          timestamp,
          kind: 'status',
          text: summary,
        }));
      }
      continue;
    }

    if (entry.type === 'custom_message') {
      if (entry.display === false) continue;
      const { text, images } = extractUserMessageParts(entry.content);
      if (!text.trim() && images.length === 0) continue;
      messages.push(createNormalizedMessage({
        provider: 'pi',
        sessionId,
        id: `pi-custom:${entry.id}`,
        timestamp,
        kind: 'text',
        role: 'assistant',
        content: text,
        transcriptAnchorId: entry.id,
        ...(images.length > 0 ? { images } : {}),
      }));
      continue;
    }

    if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') {
      continue;
    }

    const msg = entry.message as AnyRecord;
    const role = typeof msg.role === 'string' ? msg.role : '';

    if (role === 'user') {
      const { text: rawText, images } = extractUserMessageParts(msg.content);
      const unwrappedContext = options.isRoz ? stripLegacyRozContextPrefix(rawText) : rawText;
      const unwrapped = stripSanitizedPromptWrapper(unwrappedContext);
      const parsedFiles = parseFilesInputTag(unwrapped);
      const files = parsedFiles.attachments.map((file) => ({
        name: file.name || path.basename(file.path),
        path: file.path,
      }));
      if (!parsedFiles.text && images.length === 0 && files.length === 0) continue;

      messages.push(createNormalizedMessage({
        provider: 'pi',
        sessionId,
        id: `pi:${entry.id}`,
        timestamp,
        kind: 'text',
        role: 'user',
        content: parsedFiles.text,
        transcriptAnchorId: entry.id,
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
      }));
      continue;
    }

    if (role === 'assistant') {
      const model = formatModelName(msg, currentModel);
      if (model) currentModel = model;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let blockIdx = 0;
      let emittedText = false;

      for (const rawBlock of blocks) {
        const block = asRecord(rawBlock);
        blockIdx += 1;

        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          messages.push(createNormalizedMessage({
            provider: 'pi',
            sessionId,
            id: `pi:${entry.id}:thinking:${blockIdx}`,
            timestamp,
            kind: 'thinking',
            role: 'assistant',
            model,
            content: block.thinking,
          }));
          continue;
        }

        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          emittedText = true;
          messages.push(createNormalizedMessage({
            provider: 'pi',
            sessionId,
            id: `pi:${entry.id}:text:${blockIdx}`,
            timestamp,
            kind: 'text',
            role: 'assistant',
            model,
            content: block.text,
            transcriptAnchorId: entry.id,
          }));
          continue;
        }

        if (block.type === 'toolCall') {
          const callId = typeof block.id === 'string' && block.id ? block.id : `${entry.id}:call:${blockIdx}`;
          const normalized = normalizePiToolStart(String(block.name ?? 'Tool'), block.arguments);
          const toolMsg = createNormalizedMessage({
            provider: 'pi',
            sessionId,
            id: `pi:${entry.id}:tool:${callId}`,
            timestamp,
            kind: 'tool_use',
            toolId: callId,
            toolName: normalized.toolName,
            toolInput: normalized.toolInput,
            status: 'in_progress',
            transcriptAnchorId: entry.id,
          });
          toolMessageByCallId.set(callId, { message: toolMsg, normalizedName: normalized.toolName });
          messages.push(toolMsg);
        }
      }

      if (msg.stopReason === 'error' && !emittedText) {
        const errorText = typeof msg.errorMessage === 'string' && msg.errorMessage
          ? msg.errorMessage
          : 'Pi model request failed.';
        messages.push(createNormalizedMessage({
          provider: 'pi',
          sessionId,
          id: `pi:${entry.id}:error`,
          timestamp,
          kind: 'error',
          content: errorText,
        }));
      }
      continue;
    }

    if (role === 'bashExecution') {
      const command = typeof msg.command === 'string' ? msg.command : '';
      const output = typeof msg.output === 'string' ? msg.output : '';
      const cancelled = Boolean(msg.cancelled);
      const exitCode = typeof msg.exitCode === 'number' && Number.isFinite(msg.exitCode)
        ? msg.exitCode
        : undefined;
      const isError = cancelled || (exitCode !== undefined && exitCode !== 0);
      const outputParts: string[] = [];
      if (output) outputParts.push(output);
      if (cancelled) {
        outputParts.push('[Command cancelled]');
      } else if (exitCode !== undefined && exitCode !== 0 && !output) {
        outputParts.push(`Command exited with code ${exitCode}.`);
      }
      if (msg.truncated && typeof msg.fullOutputPath === 'string' && msg.fullOutputPath) {
        outputParts.push(`[Output truncated; full output saved to ${msg.fullOutputPath}]`);
      }
      const resultContent = outputParts.join('\n');
      if (command || resultContent) {
        messages.push(createNormalizedMessage({
          provider: 'pi',
          sessionId,
          id: `pi:${entry.id}:bash`,
          timestamp,
          kind: 'tool_use',
          toolId: `bash:${entry.id}`,
          toolName: 'Bash',
          toolInput: { command },
          status: isError ? 'error' : 'completed',
          toolResult: {
            content: resultContent,
            isError,
          },
          transcriptAnchorId: entry.id,
        }));
      }
      continue;
    }

    if (role === 'toolResult') {
      const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : '';
      const target = callId ? toolMessageByCallId.get(callId) : undefined;
      const isError = Boolean(msg.isError);
      if (target) {
        const resultPayload = buildPiToolResult(
          target.normalizedName,
          { content: msg.content, details: msg.details },
          isError,
        );
        target.message.status = isError ? 'error' : 'completed';
        target.message.toolResult = resultPayload;
      }
    }
  }

  return messages;
}

/**
 * Reads a Pi session's transcript directly from its native v3 JSONL file (single source of truth),
 * falling back to legacy `session_messages` rows only if a pre-migration session has no JSONL file.
 * Used by `list/pi/pi.provider.ts` (`sessions.fetchHistory`).
 */
export async function fetchPiSessionHistory(
  sessionId: string,
  options: FetchHistoryOptions = {},
): Promise<FetchHistoryResult> {
  const sessionRow = sessionsDb.getSessionById(sessionId);
  const providerSessionId = options.providerSessionId ?? sessionRow?.provider_session_id ?? null;
  const projectPath = options.projectPath ?? sessionRow?.project_path ?? null;

  let filePath: string | null = null;
  if (options.transcriptPath && existsSync(options.transcriptPath)) {
    filePath = options.transcriptPath;
  } else if (providerSessionId) {
    try {
      const storedPath = sessionRow && sessionRow.provider_session_id === providerSessionId
        ? sessionRow.jsonl_path
        : null;
      filePath = await resolvePiSessionFile(sessionId, providerSessionId, storedPath, projectPath);
    } catch {
      filePath = null;
    }
  }

  if (!filePath) {
    // Graceful fallback for pre-migration archived Pi sessions that only have legacy session_messages rows.
    const legacy = await sessionMessagesDb.fetchHistory(sessionId, options);
    if (legacy.messages.length > 0) return legacy;
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: options.offset ?? 0,
      limit: options.limit ?? null,
    };
  }

  const rawContent = await readFile(filePath, 'utf8');
  const parsed = parsePiSessionContent(rawContent);
  const branch = extractPiActiveBranch(parsed.entries, parsed.leafId);
  const allMessages = projectPiBranchToMessages(sessionId, branch, {
    isRoz: rozSession(sessionId),
  });
  const limit = options.limit ?? null;
  const offset = options.offset ?? 0;
  const { page: messages, hasMore } = sliceTailPage(allMessages, limit, offset);
  const storedUsage = sessionExtensionsDb.readUsage(sessionId);
  const nativeUsage = options.readOnly ? null : findPiTokenUsageInBranch(branch);
  let tokenUsage: unknown = storedUsage;
  if (nativeUsage) {
    const total = storedUsage?.total ?? await lookupPiModelContextWindow(nativeUsage.model);
    tokenUsage = nativeUsage.compacted
      ? {
          used: 0,
          ...(total ? { total } : {}),
          ...(nativeUsage.cost !== undefined ? { cost: nativeUsage.cost } : {}),
        }
      : {
          used: nativeUsage.used,
          ...(total ? { total } : {}),
          ...(nativeUsage.cost !== undefined ? { cost: nativeUsage.cost } : {}),
          inputTokens: nativeUsage.inputTokens,
          outputTokens: nativeUsage.outputTokens,
          cacheReadTokens: nativeUsage.cacheReadTokens,
          cacheCreationTokens: nativeUsage.cacheCreationTokens,
          cacheTokens: nativeUsage.cacheTokens,
          breakdown: nativeUsage.breakdown,
        };
  }

  return {
    messages,
    total: allMessages.length,
    hasMore,
    offset,
    limit,
    ...(tokenUsage ? { tokenUsage } : {}),
  };
}

function readPiTokenUsageFromCompleteText(content: string): PiTokenUsageSnapshot | null {
  try {
    const parsed = parsePiSessionContent(content);
    return findPiTokenUsageInBranch(extractPiActiveBranch(parsed.entries, parsed.leafId));
  } catch {
    return findPiTokenUsageInText(content);
  }
}

/**
 * Resolves the latest context-window usage snapshot for one Pi session from its
 * native JSONL file (tail-first, falling back to full read or stored usage).
 * Used by `list/pi/pi.provider.ts` (`usage.getSessionTokenUsage`).
 */
export async function getPiSessionTokenUsage(
  args: ProviderTokenUsageLookupArgs,
): Promise<ProviderTokenUsageResult> {
  const { session } = args;
  const storedUsage = sessionExtensionsDb.readUsage(session.session_id);
  let piFilePath = session.jsonl_path && args.fileExists(session.jsonl_path)
    ? session.jsonl_path
    : null;
  if (!piFilePath && session.provider_session_id) {
    piFilePath = await resolvePiSessionFile(
      session.session_id,
      session.provider_session_id,
      session.jsonl_path,
      session.project_path,
    ).catch(() => null);
  }
  if (piFilePath && args.fileExists(piFilePath)) {
    const tail = await args.readTextFileTail(piFilePath, args.tailBytes);
    let parsed = tail.isComplete
      ? readPiTokenUsageFromCompleteText(tail.content)
      : findPiTokenUsageInText(tail.content);
    if (!tail.isComplete && (!parsed || (parsed.cost === undefined && tail.content.includes('"cost"')))) {
      parsed = readPiTokenUsageFromCompleteText(await args.readTextFile(piFilePath)) ?? parsed;
    }
    if (parsed) {
      const total = storedUsage?.total ?? await lookupPiModelContextWindow(parsed.model);
      if (parsed.compacted) {
        return {
          used: 0,
          ...(total ? { total } : {}),
          ...(parsed.cost !== undefined ? { cost: parsed.cost } : {}),
        };
      }
      return {
        used: parsed.used,
        ...(total ? { total } : {}),
        ...(parsed.cost !== undefined ? { cost: parsed.cost } : {}),
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheCreationTokens: parsed.cacheCreationTokens,
        cacheTokens: parsed.cacheTokens,
        breakdown: parsed.breakdown,
      };
    }
  }
  return storedUsage ?? { used: 0, contextUnavailable: true };
}

/**
 * Yields user-visible searchable messages from a Pi session's active JSONL branch.
 * Used by `list/pi/pi.provider.ts` (`sessions.searchMessages`).
 */
export async function* searchPiSessionMessages(
  session: ProviderSessionRecord,
  context: { isAborted: () => boolean; onIncomplete?: () => void },
): AsyncGenerator<ProviderSearchableMessage> {
  if (!session.jsonl_path || context.isAborted()) return;
  const seenMessageFingerprints = new Set<string>();
  try {
    const parsed = await parsePiSessionFile(session.jsonl_path, context.onIncomplete);
    const branch = extractPiActiveBranch(parsed.entries, parsed.leafId);

    for (const entry of branch) {
      if (context.isAborted()) break;
      if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') {
        continue;
      }
      const msg = entry.message as AnyRecord;
      const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : null;
      if (!role) continue;

      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .map((block: unknown) => {
            if (!block || typeof block !== 'object') return '';
            const rec = block as AnyRecord;
            if (rec.type === 'text' && typeof rec.text === 'string') return rec.text;
            if (!context.onIncomplete && rec.type === 'thinking' && typeof rec.thinking === 'string') return rec.thinking;
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }

      if (context.onIncomplete && role === 'user') {
        text = stripSanitizedPromptWrapper(stripLegacyRozContextPrefix(text));
      }
      if (!text.trim()) continue;
      const fingerprint = `${role}:${text.trim().toLowerCase()}`;
      if (seenMessageFingerprints.has(fingerprint)) continue;
      seenMessageFingerprints.add(fingerprint);

      yield {
        id: entry.id,
        role,
        text,
        timestamp: entry.timestamp ? String(entry.timestamp) : null,
      };
    }
  } catch {
    context.onIncomplete?.();
    // Skip unreadable/malformed Pi transcripts without aborting global search.
  }
}
