import { setTimeout as delay } from 'node:timers/promises';

import { isInstructionEntryValueTooLargeError } from '@opencode/client';
import type { OpenCodeClient } from '@opencode/client';

import {
  getRozMcpEndpointUrl,
  getRozProviderHooks,
} from '@/modules/providers/services/roz-mcp-bridge.service.js';
import {
  buildRozRoleInstructions,
  verifyRozMcpTools,
} from '@/modules/providers/services/roz-turn-preflight.js';
import { readObjectRecord } from '@/shared/utils.js';

import { parseOpenCodeJsonc } from './opencode-config.js';
import { acquireSharedOpenCodeServer } from './opencode-server.provider.js';

/** OpenCode launches a private host for each Roz run. Task reporting is bound to the execution session. */
export function rozHostConfig(roz: { task: string; capability: string }) {
  if (!roz.capability) return undefined;
  const inline = parseOpenCodeJsonc(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  if (!inline) throw new Error('Invalid OPENCODE_CONFIG_CONTENT');
  const nativeMcp = readObjectRecord(inline.mcp);
  return JSON.stringify({
    ...inline,
    mcp: {
      ...nativeMcp,
      servers: {
        ...readObjectRecord(nativeMcp?.servers),
        cloudcli_roz: {
          type: 'remote',
          codemode: false,
          oauth: false,
          url: getRozMcpEndpointUrl(),
          headers: { Authorization: 'Bearer ' + roz.capability },
        },
      },
    },
  });
}

const INSTRUCTION_ENTRY_MAX_BYTES = 262_144;
const ROZ_PROFILE_ENTRY_KEY = 'cloudcli-roz-profile';
const ROZ_CONTEXT_ENTRY_KEY = 'cloudcli-roz-context';
const ROZ_QUOTE_ENTRY_KEY = 'cloudcli-roz-quote';
const ROZ_CONTEXT_KEYS = [
  ROZ_PROFILE_ENTRY_KEY,
  ROZ_CONTEXT_ENTRY_KEY,
  ROZ_QUOTE_ENTRY_KEY,
] as const;

type InstructionEntryValue = Parameters<OpenCodeClient['session']['instructions']['entry']['put']>[0]['value'];

type RozInstructionEntry = {
  key: (typeof ROZ_CONTEXT_KEYS)[number];
  value: Record<string, unknown> | null;
};

/** Splits serialized interactive Roz context into cache-friendly OpenCode instruction entries, omitting `request` and internal flags. */
function buildRozContextEntries(rawContext: string): RozInstructionEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContext);
  } catch {
    return null;
  }
  const record = readObjectRecord(parsed);
  if (!record) return null;

  const profile: Record<string, unknown> = {};
  for (const field of ['instructions', 'profile', 'memory'] as const) {
    const value = record[field];
    if (typeof value === 'string' ? value.length > 0 : value != null) {
      profile[field] = value;
    }
  }

  const quote = readObjectRecord(record.quotedEvent);

  const dynamicContext: Record<string, unknown> = {};
  const excluded = new Set(['interactive', 'request', 'instructions', 'profile', 'memory', 'quotedEvent']);
  for (const key of Object.keys(record).sort()) {
    if (excluded.has(key)) continue;
    const value = record[key];
    if (value !== undefined && value !== null) {
      dynamicContext[key] = value;
    }
  }

  return [
    { key: ROZ_PROFILE_ENTRY_KEY, value: Object.keys(profile).length > 0 ? profile : null },
    { key: ROZ_CONTEXT_ENTRY_KEY, value: Object.keys(dynamicContext).length > 0 ? dynamicContext : null },
    { key: ROZ_QUOTE_ENTRY_KEY, value: quote },
  ];
}

async function removeInstructionEntryIfSupported(
  client: OpenCodeClient,
  sessionID: string,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  if (typeof client.session.instructions.entry.remove === 'function') {
    await client.session.instructions.entry.remove({ sessionID, key }, { signal });
  }
}

async function syncRozContextEntries(
  client: OpenCodeClient,
  sessionID: string,
  rawContext: string | null | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (!rawContext) return false;
  const entries = buildRozContextEntries(rawContext);
  if (!entries) return false;

  // Verify every entry fits within OpenCode's 256 KiB per-key limit before mutating any key.
  for (const entry of entries) {
    if (entry.value !== null && Buffer.byteLength(JSON.stringify(entry.value), 'utf8') > INSTRUCTION_ENTRY_MAX_BYTES) {
      for (const key of ROZ_CONTEXT_KEYS) {
        await removeInstructionEntryIfSupported(client, sessionID, key, signal);
      }
      return false;
    }
  }

  try {
    for (const entry of entries) {
      if (entry.value !== null) {
        await client.session.instructions.entry.put(
          { sessionID, key: entry.key, value: entry.value as InstructionEntryValue },
          { signal },
        );
      } else {
        await removeInstructionEntryIfSupported(client, sessionID, entry.key, signal);
      }
    }
    return true;
  } catch (error) {
    if (isInstructionEntryValueTooLargeError(error)) {
      for (const key of ROZ_CONTEXT_KEYS) {
        await removeInstructionEntryIfSupported(client, sessionID, key, signal);
      }
      return false;
    }
    throw error;
  }
}

/** Attach the Roz role and optional interactive context to the native session independently of its plan or execution agent. Returns whether `roz.context` was injected via instruction entries. */
export async function prepareRozHost(
  client: OpenCodeClient,
  directory: string,
  sessionID: string,
  roz: { owner: number; task: string; role?: string; capability: string; reportToken?: string; sideChat?: boolean; reviewEnabled?: boolean; context?: string | null },
  signal: AbortSignal,
  appSessionId?: string | null,
): Promise<boolean> {
  const strings = getRozProviderHooks().strings(roz.owner);
  // Key report credentials by CloudCLI's app session id (matching Codex) so task deletion cleans them up reliably.
  const reportSessionId = appSessionId || sessionID;
  await client.session.instructions.entry.put({
    sessionID,
    key: 'cloudcli-roz',
    value: await buildRozRoleInstructions({
      task: roz.task,
      sideChat: roz.sideChat,
      reviewer: roz.role === 'reviewer',
      sessionId: reportSessionId,
      reportToken: roz.reportToken,
      separator: ' ',
    }),
  }, { signal });
  const contextInjected = await syncRozContextEntries(client, sessionID, roz.context, signal);
  if (!roz.capability) return contextInjected;
  // V2 creates its native MCP registry lazily during prompt execution. Check its effective config
  // and exercise the scoped endpoint before sending; the model uses the native transport afterwards.
  const entries = await client.config.get({ location: { directory } }, { signal });
  const server = entries
    .flatMap((entry) =>
      entry.type === 'document' && entry.info.mcp?.servers?.cloudcli_roz
        ? [entry.info.mcp.servers.cloudcli_roz]
        : [],
    )
    .at(-1);
  const url = getRozMcpEndpointUrl();
  if (server?.type !== 'remote' || server.url !== url)
    throw new Error(strings.taskServer);
  await verifyRozMcpTools({
    capability: roz.capability,
    owner: roz.owner,
    task: roz.task,
    sideChat: roz.sideChat,
    reviewer: roz.role === 'reviewer',
    reviewEnabled: roz.reviewEnabled,
    signal,
    timeoutMs: 5_000,
  });
  return contextInjected;
}

/** Relocates a native OpenCode Roz session to a new workspace directory. Used by `list/opencode/opencode.provider.ts`. */
export async function relocateOpenCodeRozThread(thread: string, directory: string): Promise<boolean> {
  const signal = AbortSignal.timeout(15_000);
  const { server, client } = await acquireSharedOpenCodeServer(signal);
  try {
    await client.session.move({ sessionID: thread, directory }, { signal });
    // move acknowledges the inbox item before the native project location is committed.
    while (!signal.aborted) {
      const session = await client.session.get({ sessionID: thread }, { signal });
      if (session.location.directory === directory) return true;
      await delay(150, undefined, { signal });
    }
    return false;
  } finally {
    server.close();
  }
}
