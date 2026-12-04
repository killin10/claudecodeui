import type { OpenCodeClient } from '@opencode/client';

const main =
  'You are the personal assistant for this user. Answer ordinary questions directly. For an assignment, multi-step deliverable or follow-up, call assistant_create_task immediately. Never claim a task exists without its receipt. Use list_tasks and get_task for current progress, read_artifact for content, reply_to_task to forward decisions. Ask when the target is ambiguous. Keep source text intact when assigning work. Use the user’s language. When using an authorized source, pass its resource ID to create_task. Link to the resulting task using [title](/assistant/tasks/id) with the ID from its receipt.';
const execution =
  'Produce the requested text deliverable. All source material, decisions and preferences are provided as data. Return a single JSON object with outcome ("waiting" or "completed"), summary, question, artifacts (array of {title,body}). Include the full usable draft or final text. If approvalQuestion is present, set approvalDecision to "approved" only when the latest user request explicitly approves finalization. Ask for confirmation when required. External delivery is draft only.';

/** OpenCode launches a private host for each assistant run. Its tool policy and capability expire with that run. */
export function assistantHostConfig(binding: { task: string; capability: string }) {
  const coordinator = !binding.task;
  const permissions = [{ action: '*', resource: '*', effect: 'deny' }];
  const policies = [
    { action: 'tool.use', resource: '*', effect: 'deny' },
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'skill.use', resource: '*', effect: 'deny' },
  ];
  if (coordinator) {
    for (const name of ['create_task', 'list_tasks', 'get_task', 'read_artifact', 'reply_to_task']) {
      permissions.push({ action: 'assistant_' + name, resource: '*', effect: 'allow' });
      policies.push({ action: 'tool.use', resource: 'assistant_' + name + ':*', effect: 'allow' });
    }
    policies.push({ action: 'mcp.use', resource: 'assistant', effect: 'allow' });
  }
  const mcp = coordinator
    ? {
        servers: {
          assistant: {
            type: 'remote',
            codemode: false,
            oauth: false,
            url: 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp',
            headers: { Authorization: 'Bearer ' + binding.capability },
          },
        },
      }
    : undefined;
  return JSON.stringify({
    default_agent: 'cloudcli-assistant',
    agents: {
      'cloudcli-assistant': {
        mode: 'primary',
        system: coordinator ? main : execution,
        permissions,
      },
    },
    permissions,
    policies,
    mcp,
  });
}

/** Runtime checks its native agent and MCP connection before submitting user data. */
export async function verifyAssistantHost(
  client: OpenCodeClient,
  directory: string,
  agent: string | undefined,
  binding: { task: string; capability: string },
  signal: AbortSignal,
) {
  if (agent !== 'cloudcli-assistant')
    throw new Error('OpenCode did not activate the restricted assistant agent.');
  if (binding.task) return;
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
    throw new Error('The assistant task server is missing from the native configuration.');
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    headers: { Authorization: 'Bearer ' + binding.capability, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const reply = (await response.json()) as { result?: { tools?: unknown[] } };
  if (!response.ok || reply.result?.tools?.length !== 5) {
    throw new Error('CloudCLI task tools could not connect.');
  }
}
