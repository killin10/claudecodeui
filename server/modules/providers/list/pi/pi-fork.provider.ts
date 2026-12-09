import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import type { AnyRecord, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, SIDE_CONVERSATION_BOUNDARY_PROMPT } from '@/shared/utils.js';

import {
  isolateForkedPiSessionFile,
  PI_ISOLATED_FLAGS,
  preparePiAgent,
  resolvePiSessionFile,
} from './pi-environment.js';
import { formatPiModelArgs } from './pi-models.provider.js';
import { PiRpc } from './pi-rpc.js';

/**
 * Whole-session fork contract for Pi via its native `clone` RPC command.
 * Stores each cloned session JSONL in an isolated bucket under `pi-sessions/`.
 * Used by `list/pi/pi.provider.ts`.
 */
export const piFork: IProviderFork = {
  requiresTranscriptFile: false,

  async forkSession({ sessionId, providerSessionId, jsonlPath, projectPath, upToAnchorId }) {
    if (upToAnchorId) {
      throw new AppError('Pi supports only whole-session forks.', {
        statusCode: 409,
        code: 'FORK_ANCHOR_UNSUPPORTED',
      });
    }
    const sourceFile = await resolvePiSessionFile(sessionId, providerSessionId, jsonlPath);
    const agent = await preparePiAgent();
    const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-fork-'));
    const rpc = new PiRpc(
      [
        ...PI_ISOLATED_FLAGS,
        '--agent-dir', agent.directory,
        '--session-dir', tempDir,
        '--session', sourceFile,
        '--no-mcp',
        '--no-tools',
      ],
      projectPath || agent.directory,
      process.env,
      () => {},
    );
    try {
      const cloned = await rpc.request('clone');
      if (cloned.cancelled) {
        throw new Error('Pi cancelled cloning this session.');
      }
      const state = await rpc.request('get_state');
      if (typeof state.sessionId !== 'string' || !state.sessionId || typeof state.sessionFile !== 'string' || !state.sessionFile) {
        throw new Error('Pi did not return the cloned session file.');
      }
      if (state.sessionId === providerSessionId || path.resolve(state.sessionFile) === path.resolve(sourceFile)) {
        throw new Error('Pi clone did not create a distinct session.');
      }
      await rpc.close();
      const isolatedPath = await isolateForkedPiSessionFile(state.sessionFile, state.sessionId);
      return { providerSessionId: state.sessionId, jsonlPath: isolatedPath };
    } finally {
      await rpc.close().catch(() => {});
      await rm(tempDir, { recursive: true, force: true });
      await agent.cleanup();
    }
  },
};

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
