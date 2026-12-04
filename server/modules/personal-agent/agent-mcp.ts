import { createHash } from 'node:crypto';

import express from 'express';

import { getConnection } from '@/modules/database/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';

import { assistantProviders, type AgentRun } from '../../../shared/personal-agent.js';

import { recordTaskEvent, referencedEvent } from './agent-events.js';
import { agentWorkspace } from './agent-workspace.js';
import { agentService, bounded, command, parseExecution } from './agent.service.js';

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
      cwd: { type: 'string', description: 'Optional server directory explicitly requested for this task.' },
      requiresApproval: { type: 'boolean' },
      provider: {
        type: 'string',
        enum: Object.keys(assistantProviders),
        description: 'Optional executor explicitly requested by the user. Otherwise inherit the main turn.',
      },
      model: { type: 'string', description: 'Optional cloud model explicitly requested for this task.' },
      effort: {
        type: 'string',
        description: 'Optional reasoning effort explicitly requested for this task.',
      },
      resourceIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional IDs of authorized source texts.',
      },
    },
    ['title', 'requirement', 'criteria', 'requiresApproval'],
  ),
  tool(
    'list_tasks',
    'Find tasks by title, status or ISO date range.',
    { query: text, status: text, since: text, until: text },
    [],
  ),
  tool('get_task', 'Read task progress, pending question, revision and available artifact IDs.', {
    taskId: text,
  }),
  tool(
    'read_artifact',
    'Read a specific immutable artifact or a character range.',
    {
      taskId: text,
      artifactId: text,
      offset: { type: 'integer', minimum: 0 },
      length: { type: 'integer', minimum: 1 },
    },
    ['taskId', 'artifactId'],
  ),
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

async function invoke(run: AgentRun & { capability: string }, name: string, args: Record<string, unknown>) {
  const owner = run.owner;
  if (run.task) {
    if (name !== 'notify_user') throw new Error('Unknown task tool.');
    const message = bounded(args.message, 'message', 8000);
    const key = createHash('sha256').update(message).digest('hex');
    return command(owner, run.id + ':notify:' + key, message, () => ({ eventId: recordTaskEvent(run, 'progress', message) }));
  }
  if (name === 'list_tasks') {
    return agentService
      .list(owner, args, 0, 50)
      .map(({ id, title, revision, status, summary, question, questionId }) => ({
        id,
        title,
        revision,
        status,
        summary,
        question, questionId,
      }));
  }
  if (name === 'create_task') {
    const selection = parseExecution({ provider: args.provider, model: args.model, effort: args.effort }, run);
    if (args.provider !== undefined || args.model !== undefined || args.effort !== undefined) {
      selection.model = await sessionControlService.validateModel(
        selection.provider,
        undefined,
        selection.model || undefined,
        selection.effort,
      );
      if (!liveRun(run.capability)) throw new Error('Assistant turn has ended.');
    }
    const cwd = args.cwd ? await agentWorkspace.resolveDirectory(args.cwd, false) : '';
    if (!liveRun(run.capability)) throw new Error('Assistant turn has ended.');
    return command(owner, run.id + ':create:' + bounded(args.title, 'title', 200), args, () =>
      agentService.create(owner, selection, {
        ...args,
        cwd,
        resourceIds: args.resourceIds ?? JSON.parse(run.input).resources?.map((r: { id: string }) => r.id),
      }),
    );
  }
  const id = bounded(args.taskId, 'taskId', 80);
  if (name === 'reply_to_task') {
    // A newly assigned task can only receive a follow-up from a later user message.
    const quote = referencedEvent(owner, JSON.parse(run.input).request);
    if (quote && (quote.taskId !== id || (quote.kind === 'question' && args.questionId !== quote.reference)))
      throw new Error('The reply must target the quoted task and its original question. Check its current state.');
    const createdNow = getConnection()
      .prepare(
        `SELECT 1 FROM agent_commands WHERE owner=? AND id LIKE ?
      AND json_extract(result,'$.id')=? LIMIT 1`,
      )
      .get(owner, run.id + ':create:%', id);
    if (createdNow) throw new Error('This task was just accepted. Wait for a new user reply.');
    return command(owner, run.id + ':reply:' + id, args, () => {
      agentService.reply(owner, id, args);
      return { taskId: id, accepted: true, status: agentService.task(owner, id).status, effective: 'next_run' };
    });
  }
  const detail = agentService.detail(owner, id);
  if (name === 'get_task')
    return {
      ...detail.task,
      artifacts: detail.artifacts.map(({ id, title, version }) => ({ id, title, version })),
    };
  if (name === 'read_artifact') {
    const artifact = detail.artifacts.find((item) => item.id === args.artifactId);
    if (!artifact) throw new Error('Artifact not found.');
    const offset = Number(args.offset ?? 0),
      length = Number(args.length ?? 120000);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1)
      throw new Error('Invalid text range.');
    return { ...artifact, total: artifact.body.length, body: artifact.body.slice(offset, offset + length) };
  }
  throw new Error('Unknown tool.');
}

function liveRun(capability: string) {
  return getConnection()
    .prepare(
      `SELECT r.* FROM agent_runs r JOIN session_submissions s ON s.id=r.submission
     WHERE r.capability=? AND s.user_id=r.owner AND s.session_id=r.session AND r.state='active' AND s.state='running'`,
    )
    .get(capability) as (AgentRun & { capability: string }) | undefined;
}

/** A live submission can invoke the tools assigned to its main or task session. */
export function agentMcpRouter() {
  const router = express.Router();
  router.post('/', async (req, res) => {
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') ?? '');
    const run = bearer && liveRun(bearer[1]);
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
    else if (method === 'tools/list') send({ tools: run.task ? [tool('notify_user', 'Send an important update to the user and continue working.', { message: text })] : tools });
    else if (method === 'ping') send({});
    else if (method === 'tools/call') {
      try {
        const result = await invoke(run, params.name, params.arguments ?? {});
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
