import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assistantSession, sessionsDb } from '@/modules/database/index.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import type { AnyRecord, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, SIDE_CONVERSATION_BOUNDARY_PROMPT } from '@/shared/utils.js';

import {
  PI_ISOLATED_FLAGS,
  resolvePiAgentConfig,
  resolvePiBranchTargetDir,
  resolvePiSessionFile,
} from './pi-environment.js';
import { formatPiModelArgs } from './pi-models.provider.js';
import { PiRpc } from './pi-rpc.js';
import {
  createPiBranchedSessionFile,
  extractPiActiveBranch,
  parsePiSessionFile,
} from './pi-session-file.js';

/**
 * Whole-session and per-message anchor fork contract for Pi via direct Pi v3 JSONL tree branching.
 * Writes forked sessions into Pi's native project session directory so they are immediately resumable
 * from both CloudCLI and the `pi` terminal CLI.
 * Used by `list/pi/pi.provider.ts`.
 */
export const piFork: IProviderFork = {
  requiresTranscriptFile: false,

  async forkSession({ sessionId, providerSessionId, jsonlPath, projectPath, upToAnchorId }) {
    const sourceFile = await resolvePiSessionFile(sessionId, providerSessionId, jsonlPath, projectPath);
    const isAssistant = assistantSession(sessionId);
    const targetDir = await resolvePiBranchTargetDir(projectPath, `fork:${randomUUID()}`, {
      isAssistant,
      appSessionId: isAssistant ? `fork:${randomUUID()}` : undefined,
    });
    return createPiBranchedSessionFile({
      sourceFile,
      targetDir,
      upToEntryId: upToAnchorId,
      cwd: projectPath || undefined,
    });
  },
};

/**
 * Resolves the Pi entry anchor immediately preceding the edited user prompt `anchorId`
 * directly from the session's active native Pi JSONL branch.
 * Used by `list/pi/pi.provider.ts` (`sessions.resolveEditAnchor`).
 */
export async function resolvePiEditAnchor(
  sessionId: string,
  anchorId: string,
): Promise<{ found: boolean; resumeThroughId: string | null }> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session?.provider_session_id) {
    return { found: false, resumeThroughId: null };
  }
  let sourceFile: string;
  try {
    sourceFile = await resolvePiSessionFile(
      sessionId,
      session.provider_session_id,
      session.jsonl_path,
      session.project_path,
    );
  } catch {
    return { found: false, resumeThroughId: null };
  }

  const parsed = await parsePiSessionFile(sourceFile);
  const branch = extractPiActiveBranch(parsed.entries, parsed.leafId);
  const index = branch.findIndex(
    (entry) => entry.type === 'message' && entry.message?.role === 'user' && entry.id === anchorId,
  );
  if (index < 0) {
    return { found: false, resumeThroughId: null };
  }
  for (let i = index - 1; i >= 0; i--) {
    const entry = branch[i];
    if (
      (entry.type === 'message' && entry.message?.role && entry.message.role !== 'system')
      || entry.type === 'compaction'
      || entry.type === 'branch_summary'
      || entry.type === 'custom_message'
    ) {
      return { found: true, resumeThroughId: entry.id };
    }
  }
  return { found: true, resumeThroughId: null };
}

/**
 * Rewinds a Pi session onto a fresh branched JSONL ending at `keepThroughId` (or detaches
 * when editing the very first prompt) and marks the retired native session superseded.
 * Used by `list/pi/pi.provider.ts` (`sessions.rewindSession`).
 */
export async function rewindPiSession(sessionId: string, keepThroughId: string | null): Promise<void> {
  const session = sessionsDb.getSessionById(sessionId);
  const supersededId = session?.provider_session_id;
  if (!session || !supersededId) {
    throw new AppError('This Pi session has not produced a transcript yet.', {
      code: 'EDIT_SOURCE_NOT_READY',
      statusCode: 409,
    });
  }

  if (keepThroughId === null) {
    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: supersededId,
      provider: 'pi',
      sessionId,
      jsonlPath: session.jsonl_path ?? null,
    });
    sessionsDb.detachProviderSession(sessionId);
    return;
  }

  const sourceFile = await resolvePiSessionFile(sessionId, supersededId, session.jsonl_path, session.project_path);
  const isAssistant = assistantSession(sessionId);
  const targetDir = await resolvePiBranchTargetDir(session.project_path, `rewind:${randomUUID()}`, {
    isAssistant,
    appSessionId: sessionId,
  });
  const branched = await createPiBranchedSessionFile({
    sourceFile,
    targetDir,
    upToEntryId: keepThroughId,
    cwd: session.project_path || undefined,
  });

  sessionsDb.markProviderSessionSuperseded({
    providerSessionId: supersededId,
    provider: 'pi',
    sessionId,
    jsonlPath: session.jsonl_path ?? null,
  });
  sessionsDb.repointSessionToProviderSession(sessionId, {
    providerSessionId: branched.providerSessionId,
    jsonlPath: branched.jsonlPath,
  });
}

/**
 * Answers a read-only side question by cloning the Pi session into an ephemeral directory
 * so the main conversation transcript is never mutated.
 * Used by `list/pi/pi-runtime.ts`.
 */
export async function askPiSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId || !request.projectPath) {
    return { status: 'error', error: 'Start the Pi conversation before asking a side question.', answer: '' };
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
  let answer = '';
  let failure: string | undefined;
  const settled = new AbortController();

  const sessionRow = sessionsDb.getSessionById(request.appSessionId);
  let sourceFile: string;
  try {
    sourceFile = await resolvePiSessionFile(
      request.appSessionId,
      request.providerSessionId,
      sessionRow?.jsonl_path,
      request.projectPath,
    );
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer: '' };
  }

  const agent = await resolvePiAgentConfig();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-side-'));
  let rpc: PiRpc | undefined;
  const stop = () => {
    if (rpc && !rpc.signal.aborted) rpc.send({ type: 'abort' });
    void rpc?.close();
  };
  signal.addEventListener('abort', stop, { once: true });

  try {
    signal.throwIfAborted();
    const requestedModel = typeof request.model === 'string' && request.model.trim()
      ? request.model.trim()
      : (sessionRow?.model?.trim() || undefined);
    const args = [
      ...PI_ISOLATED_FLAGS,
      '--agent-dir', agent.agentDir,
      '--session-dir', tempDir,
      '--session', sourceFile,
      '--no-mcp',
      '--tools', 'read,grep,find,ls',
      ...formatPiModelArgs(requestedModel, agent.defaultArgs),
    ];
    rpc = new PiRpc(args, request.projectPath, process.env, (event: AnyRecord) => {
      if (signal.aborted) return;
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
        const delta = String(event.assistantMessageEvent.delta ?? '');
        if (delta) {
          answer += delta;
          sink.delta(delta);
        }
      } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
        failure = event.message.stopReason === 'error'
          ? (event.message.errorMessage || 'Pi side question failed.')
          : undefined;
      } else if (event.type === 'agent_settled') {
        if (event.aborted) failure ??= 'Pi aborted the side question.';
        settled.abort();
      } else if (event.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(event.method)) {
        rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
      }
    });

    const cloned = await rpc.request('clone');
    if (cloned.cancelled) throw new Error('Pi cancelled the side-question branch.');
    signal.throwIfAborted();

    const promptText = `${SIDE_CONVERSATION_BOUNDARY_PROMPT}\n\n${request.question}`;
    const accepted = await rpc.request('prompt', { message: promptText });
    if (accepted.disposition !== 'started') {
      throw new Error(`Pi did not start the side question (${accepted.disposition}).`);
    }

    const waitSignal = AbortSignal.any([settled.signal, signal, rpc.signal]);
    if (!waitSignal.aborted) {
      await new Promise<void>((resolve) => waitSignal.addEventListener('abort', () => resolve(), { once: true }));
    }
    signal.throwIfAborted();
    if (!settled.signal.aborted) rpc.signal.throwIfAborted();
    if (failure) throw new Error(failure);
    if (!answer.trim()) throw new Error('Pi did not return an answer to the side question.');
    return { status: 'done', answer };
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer };
  } finally {
    signal.removeEventListener('abort', stop);
    await rpc?.close().catch(() => {});
    await rm(tempDir, { recursive: true, force: true });
  }
}
