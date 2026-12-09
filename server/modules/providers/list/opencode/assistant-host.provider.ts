import { setTimeout as delay } from 'node:timers/promises';

import { isInstructionEntryValueTooLargeError } from '@opencode/client';
import type { OpenCodeClient } from '@opencode/client';

import {
  callAssistantMcp,
  getAssistantMcpEndpointUrl,
  getAssistantProviderHooks,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import { readObjectRecord } from '@/shared/utils.js';

import { parseOpenCodeJsonc } from './opencode-config.js';
import { acquireSharedOpenCodeServer } from './opencode-server.provider.js';

/** OpenCode launches a private host for each assistant run. Task reporting is bound to the execution session. */
export function assistantHostConfig(assistant: { task: string; capability: string }) {
  if (!assistant.capability) return undefined;
  const inline = parseOpenCodeJsonc(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  if (!inline) throw new Error('Invalid OPENCODE_CONFIG_CONTENT');
  const nativeMcp = readObjectRecord(inline.mcp);
  return JSON.stringify({
    ...inline,
    mcp: {
      ...nativeMcp,
      servers: {
        ...readObjectRecord(nativeMcp?.servers),
        assistant: {
          type: 'remote',
          codemode: false,
          oauth: false,
          url: getAssistantMcpEndpointUrl(),
          headers: { Authorization: 'Bearer ' + assistant.capability },
        },
      },
    },
  });
}

const INSTRUCTION_ENTRY_MAX_BYTES = 262_144;
const ASSISTANT_PROFILE_ENTRY_KEY = 'cloudcli-assistant-profile';
const ASSISTANT_CONTEXT_ENTRY_KEY = 'cloudcli-assistant-context';
const ASSISTANT_QUOTE_ENTRY_KEY = 'cloudcli-assistant-quote';
const ASSISTANT_CONTEXT_KEYS = [
  ASSISTANT_PROFILE_ENTRY_KEY,
  ASSISTANT_CONTEXT_ENTRY_KEY,
  ASSISTANT_QUOTE_ENTRY_KEY,
] as const;

type InstructionEntryValue = Parameters<OpenCodeClient['session']['instructions']['entry']['put']>[0]['value'];

type AssistantInstructionEntry = {
  key: (typeof ASSISTANT_CONTEXT_KEYS)[number];
  value: Record<string, unknown> | null;
};

/** Splits serialized interactive assistant context into cache-friendly OpenCode instruction entries, omitting `request` and internal flags. */
function buildAssistantContextEntries(rawContext: string): AssistantInstructionEntry[] | null {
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
    { key: ASSISTANT_PROFILE_ENTRY_KEY, value: Object.keys(profile).length > 0 ? profile : null },
    { key: ASSISTANT_CONTEXT_ENTRY_KEY, value: Object.keys(dynamicContext).length > 0 ? dynamicContext : null },
    { key: ASSISTANT_QUOTE_ENTRY_KEY, value: quote },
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

async function syncAssistantContextEntries(
  client: OpenCodeClient,
  sessionID: string,
  rawContext: string | null | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (!rawContext) return false;
  const entries = buildAssistantContextEntries(rawContext);
  if (!entries) return false;

  // Verify every entry fits within OpenCode's 256 KiB per-key limit before mutating any key.
  for (const entry of entries) {
    if (entry.value !== null && Buffer.byteLength(JSON.stringify(entry.value), 'utf8') > INSTRUCTION_ENTRY_MAX_BYTES) {
      for (const key of ASSISTANT_CONTEXT_KEYS) {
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
      for (const key of ASSISTANT_CONTEXT_KEYS) {
        await removeInstructionEntryIfSupported(client, sessionID, key, signal);
      }
      return false;
    }
    throw error;
  }
}

/** Attach the assistant role and optional interactive context to the native session independently of its plan or execution agent. Returns whether `assistant.context` was injected via instruction entries. */
export async function prepareAssistantHost(
  client: OpenCodeClient,
  directory: string,
  sessionID: string,
  assistant: { owner: number; task: string; capability: string; context?: string | null },
  signal: AbortSignal,
  appSessionId?: string | null,
): Promise<boolean> {
  const hooks = getAssistantProviderHooks();
  const strings = hooks.strings(assistant.owner);
  // Key report credentials by CloudCLI's app session id (matching Codex) so task deletion cleans them up reliably.
  const reportSessionId = appSessionId || sessionID;
  const background = assistant.task && assistant.capability ? await hooks.backgroundReportInstructions(reportSessionId, assistant.capability) : '';
  await client.session.instructions.entry.put({
    sessionID,
    key: 'cloudcli-assistant',
    value: [hooks.instructions(assistant.task), background].filter(Boolean).join(' '),
  }, { signal });
  const contextInjected = await syncAssistantContextEntries(client, sessionID, assistant.context, signal);
  if (!assistant.capability) return contextInjected;
  // V2 creates its native MCP registry lazily during prompt execution. Check its effective config
  // and exercise the scoped endpoint before sending; the model uses the native transport afterwards.
  const entries = await client.config.get({ location: { directory } }, { signal });
  const server = entries
    .flatMap((entry) =>
      entry.type === 'document' && entry.info.mcp?.servers?.assistant
        ? [entry.info.mcp.servers.assistant]
        : [],
    )
    .at(-1);
  const url = getAssistantMcpEndpointUrl();
  if (server?.type !== 'remote' || server.url !== url)
    throw new Error(strings.taskServer);
  const result = await callAssistantMcp(assistant.capability, 'tools/list', {}, {
    owner: assistant.owner,
    signal,
    timeoutMs: 5_000,
  });
  const tools = result.tools;
  // Probe the capabilities required by the registered assistant role.
  const required = hooks.requiredTools(assistant.task);
  const available = new Set(Array.isArray(tools) ? tools.map(tool => readObjectRecord(tool)?.name) : []);
  if (!required.every(name => available.has(name))) {
    throw new Error(strings.toolsOffline);
  }
  return contextInjected;
}

/** Relocates a native OpenCode assistant session to a new workspace directory. Used by `assistant-directory.service.ts`. */
export async function relocateOpenCodeAssistantThread(thread: string, directory: string): Promise<boolean> {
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
