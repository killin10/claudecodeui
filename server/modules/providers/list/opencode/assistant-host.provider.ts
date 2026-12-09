import { setTimeout as delay } from 'node:timers/promises';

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

/** Attach the assistant role to the native session independently of its plan or execution agent. */
export async function prepareAssistantHost(
  client: OpenCodeClient,
  directory: string,
  sessionID: string,
  assistant: { owner: number; task: string; capability: string },
  signal: AbortSignal,
  appSessionId?: string | null,
) {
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
  if (!assistant.capability) return;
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
