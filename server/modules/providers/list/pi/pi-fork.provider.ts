import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sessionMessagesDb, sessionsDb } from '@/modules/database/index.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import type { AnyRecord, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, SIDE_CONVERSATION_BOUNDARY_PROMPT } from '@/shared/utils.js';

import {
  createPiIsolatedBucketDir,
  PI_ISOLATED_FLAGS,
  preparePiAgent,
  resolvePiSessionFile,
} from './pi-environment.js';
import { formatPiModelArgs } from './pi-models.provider.js';
import { PiRpc } from './pi-rpc.js';
import { createPiBranchedSessionFile } from './pi-session-file.js';

/**
 * Whole-session and per-message anchor fork contract for Pi via direct Pi v3 JSONL tree branching.
 * Stores each branched JSONL in its own isolated bucket under `pi-sessions/`.
 * Used by `list/pi/pi.provider.ts`.
 */
export const piFork: IProviderFork = {
  requiresTranscriptFile: false,

  async forkSession({ sessionId, providerSessionId, jsonlPath, projectPath, upToAnchorId }) {
    const sourceFile = await resolvePiSessionFile(sessionId, providerSessionId, jsonlPath);
    const targetDir = await createPiIsolatedBucketDir(`fork:${randomUUID()}`);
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
 * within the session's active (post-context-clear) transcript segment.
 * Used by `list/pi/pi.provider.ts` (`sessions.resolveEditAnchor`).
 */
export async function resolvePiEditAnchor(
  sessionId: string,
  anchorId: string,
): Promise<{ found: boolean; resumeThroughId: string | null }> {
  const messages = sessionMessagesDb.listActiveSegmentMessages(sessionId);
  const index = messages.findIndex(
    (msg) => msg.role === 'user' && msg.transcriptAnchorId === anchorId,
  );
  if (index < 0) {
    return { found: false, resumeThroughId: null };
  }
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i]?.transcriptAnchorId;
    if (typeof candidate === 'string' && candidate.trim()) {
      return { found: true, resumeThroughId: candidate };
    }
  }
  return { found: true, resumeThroughId: null };
}

/**
 * Rewinds a Pi session onto a fresh branched JSONL ending at `keepThroughId` (or detaches
 * when editing the very first prompt) and truncates `session_messages` to match.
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
    sessionMessagesDb.truncateAfterAnchor(sessionId, null);
    return;
  }

  const sourceFile = await resolvePiSessionFile(sessionId, supersededId, session.jsonl_path);
  const targetDir = await createPiIsolatedBucketDir(`rewind:${randomUUID()}`);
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
  sessionMessagesDb.truncateAfterAnchor(sessionId, keepThroughId);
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
    sourceFile = await resolvePiSessionFile(request.appSessionId, request.providerSessionId, sessionRow?.jsonl_path);
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer: '' };
  }

  const agent = await preparePiAgent();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-side-'));
  let rpc: PiRpc | undefined;
  const stop = () => {
    if (rpc && !rpc.signal.aborted) rpc.send({ type: 'abort' });
    void rpc?.close();
  };
  signal.addEventListener('abort', stop, { once: true });

  try {
    signal.throwIfAborted();
    const args = [
      ...PI_ISOLATED_FLAGS,
      '--agent-dir', agent.directory,
      '--session-dir', tempDir,
      '--session', sourceFile,
      '--no-mcp',
      '--no-tools',
      ...formatPiModelArgs(request.model ?? undefined, agent.defaultArgs),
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
    await agent.cleanup();
  }
}
