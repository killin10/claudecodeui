import express from 'express';
import { getConnection } from '@/modules/database/index.js';
import { agentService, bounded, command } from './agent.service.js';
import type { AgentRun } from '../../../shared/personal-agent.js';

const text = { type: 'string' };
function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}
const tools = [
  tool(
    'create_task',
    'Schedule independent work. Include the full requirements, source material and approval conditions.',
    {
      title: text,
      requirement: text,
      criteria: text,
      requiresApproval: { type: 'boolean' },
    },
  ),
  tool('list_tasks', 'Find recent tasks. Filter by title and status.', { query: text, status: text }, []),
  tool('get_task', 'Read task progress, pending question, revision and available artifact IDs.', {
    taskId: text,
  }),
  tool('read_artifact', 'Read the content of a specific immutable artifact version.', {
    taskId: text,
    artifactId: text,
  }),
  tool(
    'reply_to_task',
    'Deliver the user’s actual answer or new instructions to an existing task.',
    {
      taskId: text,
      revision: { type: 'integer' },
      body: text,
      questionId: text,
      approve: { type: 'boolean', description: 'True only when the user explicitly approves finalization.' },
    },
    ['taskId', 'revision', 'body'],
  ),
];

function invoke(run: AgentRun, name: string, args: Record<string, unknown>) {
  const owner = run.owner;
  if (name === 'list_tasks') {
    const query = bounded(args.query, 'query', 200, true).toLowerCase();
    return agentService
      .list(owner)
      .filter(
        (item) => item.title.toLowerCase().includes(query) && (!args.status || item.status === args.status),
      );
  }
  if (name === 'create_task') {
    return command(owner, run.id + ':create:' + bounded(args.title, 'title', 200), args, () =>
      agentService.create(owner, run.model, args),
    );
  }
  const id = bounded(args.taskId, 'taskId', 80);
  if (name === 'reply_to_task')
    return command(owner, run.id + ':reply:' + id, args, () => agentService.reply(owner, id, args));
  const detail = agentService.detail(owner, id);
  if (name === 'get_task')
    return {
      ...detail.task,
      artifacts: detail.artifacts.map(({ id, title, version }) => ({ id, title, version })),
    };
  if (name === 'read_artifact') {
    const artifact = detail.artifacts.find((item) => item.id === args.artifactId);
    if (!artifact) throw new Error('Artifact not found.');
    return artifact;
  }
  throw new Error('Unknown tool.');
}

/** Streamable HTTP endpoint for the current main run only. Terminal runs immediately lose access. */
export function agentMcpRouter() {
  const router = express.Router();
  router.post('/', (req, res) => {
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') ?? '');
    const run =
      bearer &&
      (getConnection()
        .prepare(
          `SELECT r.* FROM agent_runs r JOIN session_submissions s
      ON s.id=r.submission WHERE r.capability=? AND r.task='' AND r.state='active' AND s.state='running'`,
        )
        .get(bearer[1]) as AgentRun | undefined);
    if (!run) {
      res.sendStatus(401);
      return;
    }
    const { id, method, params } = req.body ?? {};
    if (id === undefined) {
      res.sendStatus(202);
      return;
    }
    const send = (result: unknown) => res.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize')
      send({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'cloudcli-assistant', version: '1' },
      });
    else if (method === 'tools/list') send({ tools });
    else if (method === 'ping') send({});
    else if (method === 'tools/call') {
      try {
        const result = invoke(run, params.name, params.arguments ?? {});
        send({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (err) {
        send({
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Tool failed.' }],
        });
      }
    } else res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } });
  });
  router.all('/', (_req, res) => {
    res.sendStatus(405);
  });
  return router;
}
