import { createHash } from 'node:crypto';
import path from 'node:path';

import type { SessionUpdate } from '@agentclientprotocol/sdk';

import { rozSession, sessionExtensionsDb, sessionMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { AcpTranscript } from '@/modules/providers/acp/acp-transcript.js';
import type { NormalizedMessage } from '@/shared/types.js';

import {
  ANTIGRAVITY_DEFAULT_MODEL_ID,
  antigravityApprovalArgs,
  deleteNativeSession,
  mapAntigravityPermissionMode,
  withSandboxedAcpClient,
} from './antigravity-cli.js';

const terminals = new Set<string>();
const recovering = new Map<string, Promise<boolean>>();

async function readNativeHistory(executable: string, cwd: string, nativeId: string | null) {
  const events: SessionUpdate[] = [];
  return withSandboxedAcpClient(
    {
      executable,
      cwd,
      onUpdate: ({ sessionId, update }) => {
        if (sessionId === nativeId && ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk',
          'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) events.push(update);
      },
    },
    async ({ client }) => {
      const { agentCapabilities } = await client.initialize();
      const id = await client.open(nativeId, { loadSession: agentCapabilities?.loadSession });
      return { id, events };
    },
  );
}

function canonicalJsonValue(value: unknown): string | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJsonValue((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonValue(item) ?? 'null').join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const serialized = canonicalJsonValue(record[key]);
    if (serialized !== undefined) {
      entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }
  return `{${entries.join(',')}}`;
}

function canonicalJsonStringify(value: unknown): string {
  return canonicalJsonValue(value) ?? '';
}

function digest(events: SessionUpdate[]): string {
  return createHash('sha256').update(canonicalJsonStringify(events)).digest('hex');
}

function legacyDigest(events: SessionUpdate[]): string {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex');
}

/** Import only events after the saved prefix. Keep the checkpoint on a failed or divergent replay. */
async function importTerminal(sessionId: string, executable: string): Promise<boolean> {
  const checkpoint = sessionExtensionsDb.getTerminalCheckpoint(sessionId);
  if (!checkpoint) return false;
  const row = sessionsDb.getSessionById(sessionId);
  if (!row?.project_path || row.provider_session_id !== checkpoint.native_id) throw new Error('Antigravity session identity changed.');
  const { events } = await readNativeHistory(executable, row.project_path, checkpoint.native_id);
  const prefix = events.slice(0, checkpoint.event_count);
  const matchesCheckpoint = digest(prefix) === checkpoint.digest || legacyDigest(prefix) === checkpoint.digest;
  if (events.length < checkpoint.event_count || !matchesCheckpoint) {
    throw new Error('The native Antigravity transcript changed before the terminal handoff.');
  }
  const messages = new Map<string, NormalizedMessage>();
  const transcript = new AcpTranscript('antigravity', sessionId, () => {}, row => messages.set(row.id, row));
  for (const event of events.slice(checkpoint.event_count)) {
    if (event.sessionUpdate === 'user_message_chunk' && event.content.type === 'text') transcript.user(event.content.text, [], []);
    else transcript.update(event);
  }
  transcript.flush();
  sessionMessagesDb.finishTerminal(sessionId, checkpoint.native_id, [...messages.values()]);
  return messages.size > 0;
}

/** Replays any pending terminal checkpoint for an Antigravity session. Used by `antigravity.provider.ts` and tests. */
export async function recoverAntigravityTerminal(sessionId: string, launch: () => { executable: string }): Promise<boolean> {
  if (terminals.has(sessionId)) throw new Error('Disconnect the Antigravity terminal before continuing the chat.');
  const pending = recovering.get(sessionId);
  if (pending) return pending;
  if (!sessionExtensionsDb.getTerminalCheckpoint(sessionId)) return false;
  const work = importTerminal(sessionId, launch().executable).finally(() => recovering.delete(sessionId));
  recovering.set(sessionId, work);
  return work;
}

/** Reports whether a native Antigravity PTY currently holds the session. Used by `antigravity.provider.ts`. */
export const antigravityTerminalOpen = (sessionId: string) => terminals.has(sessionId);

/** Reserve an owner-bound session until its PTY exits and its native history is durable. */
export async function prepareAntigravityTerminal(sessionId: string, cwd: string, owner: unknown, executable: string,
  releaseIdle?: () => Promise<void>) {
  const row = sessionsDb.getSessionById(sessionId);
  if (!row?.user_id || row.user_id !== Number(owner) || row.provider !== 'antigravity' || !row.project_path ||
      path.resolve(row.project_path) !== path.resolve(cwd) || rozSession(sessionId)) {
    throw new Error('An existing Antigravity chat owned by this account is required.');
  }
  if (terminals.has(sessionId) || recovering.has(sessionId)) throw new Error('Antigravity terminal handoff is already in progress.');
  terminals.add(sessionId);
  let createdNativeId: string | null = null;
  try {
    // Reserve first so a concurrent chat cannot reopen the native session during teardown.
    await releaseIdle?.();
    await importTerminal(sessionId, executable);
    const { id: nativeId, events } = await readNativeHistory(executable, cwd, row.provider_session_id);
    if (!row.provider_session_id) createdNativeId = nativeId;
    const current = sessionsDb.getSessionById(sessionId);
    if (!current || current.provider_session_id !== row.provider_session_id || current.user_id !== row.user_id) {
      throw new Error('Antigravity session changed while opening the terminal.');
    }
    if (!row.provider_session_id) {
      sessionsDb.assignProviderSessionId(sessionId, nativeId);
      createdNativeId = null;
    }
    sessionExtensionsDb.startTerminalCheckpoint(sessionId, nativeId, events.length, digest(events));
    const args = ['--conversation', nativeId, ...antigravityApprovalArgs(row.permission_mode)];
    if (row.model && row.model !== ANTIGRAVITY_DEFAULT_MODEL_ID) args.push('--model', row.model);
    if (row.effort && row.effort !== 'default') args.push('--effort', row.effort);
    const mappedMode = row.permission_mode ? mapAntigravityPermissionMode(row.permission_mode) : null;
    if (mappedMode && mappedMode !== 'default') {
      args.push('--mode', mappedMode);
    }
    let finished: Promise<boolean> | undefined;
    return { args, finish: () => {
      if (!finished) {
        terminals.delete(sessionId);
        finished = recoverAntigravityTerminal(sessionId, () => ({ executable }));
      }
      return finished;
    } };
  } catch (error) {
    if (createdNativeId) {
      await deleteNativeSession(createdNativeId).catch((cleanupError) => {
        console.warn('[Antigravity] Could not clean up uncommitted terminal conversation:', cleanupError);
      });
    }
    terminals.delete(sessionId);
    throw error;
  }
}
