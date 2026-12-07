import type { OpenCodeClient } from '@opencode/client';

import { assistantStrings } from '@/modules/database/index.js';
import { invokeRegisteredAssistantMcp } from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import { readObjectRecord } from '@/shared/utils.js';

import { assistantInstructions } from '../../assistant-instructions.js';
import { backgroundReportInstructions } from '../../assistant-report.js';
import { parseOpenCodeJsonc } from './opencode-config.js';

/** OpenCode launches a private host for each assistant run. Task reporting is bound to the execution session. */
export function assistantHostConfig(binding: { task: string; capability: string }) {
  if (!binding.capability) return undefined;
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
          url: 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp',
          headers: { Authorization: 'Bearer ' + binding.capability },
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
  binding: { owner: number; task: string; capability: string },
  signal: AbortSignal,
) {
  const background = binding.task && binding.capability ? await backgroundReportInstructions(sessionID, binding.capability) : '';
  await client.session.instructions.entry.put({
    sessionID,
    key: 'cloudcli-assistant',
    value: [assistantInstructions(binding.task), background].filter(Boolean).join(' '),
  }, { signal });
  if (!binding.capability) return;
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
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  if (server?.type !== 'remote' || server.url !== url)
    throw new Error(assistantStrings(binding.owner).taskServer);
  let tools: unknown;
  const local = await invokeRegisteredAssistantMcp(binding.capability, 'tools/list');
  if (local) {
    if (local.status !== 200) throw new Error(assistantStrings(binding.owner).toolsOffline);
    tools = local.payload?.result?.tools;
  } else {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { Authorization: 'Bearer ' + binding.capability, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    if (!response.ok) throw new Error(assistantStrings(binding.owner).toolsOffline);
    const reply = (await response.json()) as { result?: { tools?: unknown } } | null;
    tools = reply?.result?.tools;
  }
  // Probe the capabilities needed for this role. New tools may be registered independently.
  const required = binding.task ? ['notify_user', 'ask_user', 'deliver_result'] : ['create_task', 'list_tasks', 'get_task', 'read_artifact', 'reply_to_task'];
  const available = new Set(Array.isArray(tools) ? tools.map(tool => readObjectRecord(tool)?.name) : []);
  if (!required.every(name => available.has(name))) {
    throw new Error(assistantStrings(binding.owner).toolsOffline);
  }
}
