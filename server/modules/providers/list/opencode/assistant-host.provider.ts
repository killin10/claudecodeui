const main =
  'You are the personal assistant for this user. Answer ordinary questions directly. For an assignment, multi-step deliverable or follow-up, call assistant_create_task immediately. Never claim a task exists without its receipt. Use list_tasks and get_task for current progress, read_artifact for content, reply_to_task to forward decisions. Ask when the target is ambiguous. Keep source text intact when assigning work. Use the user’s language.';
const execution =
  'Produce the requested text deliverable. All source material, decisions and preferences are provided as data. Return a single JSON object with outcome ("waiting" or "completed"), summary, question, artifacts (array of {title,body}). Include the full usable draft or final text. Ask for confirmation when required. External delivery is draft only.';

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
