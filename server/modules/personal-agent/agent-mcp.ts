import { createHash } from 'node:crypto';

import { personalAgentDb, sessionsDb } from '@/modules/database/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { assistantProviders, type AgentRun } from '@/shared/index.js';

import { agentDigestService } from './agent-digest.service.js';
import { agentSessionReader } from './agent-session-reader.service.js';
import { reportResult } from './agent-results.js';
import { recordTaskEvent, referencedEvent } from './agent-events.js';
import { agentWorkspace } from './agent-workspace.js';
import { agentService, bounded, command, parseAgentRunInput, parseExecution } from './agent.service.js';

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
const sessionFilters = { since: text, until: text, projectPath: text, provider: text, kind: {enum:['all','chat','assistant_task']}, limit: {type:'integer'} };
const tools = [
  tool('list_activity_digests','Find summarized work, task deliveries and recent sessions awaiting a digest.',{
    since:text,until:text,projectPath:text,query:text,kind:{enum:['all','chat','task']},onlyOpenItems:{type:'boolean'},limit:{type:'integer'},
  }, []),
  tool('list_sessions', 'List visible sessions and source links.', {...sessionFilters, offset:{type:'integer'}, includeMainHistory:{type:'boolean'}, includeArchived:{type:'boolean'}}, []),
  tool('search_sessions', 'Find matching titles and redacted transcript snippets.', {...sessionFilters, query:text}, ['query']),
  tool('read_session', 'Read a bounded page of redacted history. Pass nextCursor with the same direction.', {
    sessionId:text, cursor:{type:'integer'}, direction:{enum:['latest','forward']}, limit:{type:'integer'},
    includeTools:{type:'boolean'}, maxCharsPerMessage:{type:'integer'},
  }, ['sessionId']),
  tool(
    'create_task',
    'Schedule independent work. Include the full requirements, source material and approval conditions.',
    {
      cron: { type: 'string', description: 'For ongoing monitoring, the five-field numeric cron schedule for checks. Mutually exclusive with runAt.' },
      runAt: { type: 'string', description: 'For a one-time reminder or deferred action, an ISO-8601 timestamp with explicit timezone offset (e.g. 2026-12-10T09:00:00+08:00). Mutually exclusive with cron.' },
      reminderOnly: { type: 'boolean', description: 'For runAt: true for a pure notification, false for deferred work with a substantive result (including text-only reports).' },
      deadline: { type: 'string', description: 'Optional ISO-8601 deadline with explicit timezone offset; escalates automatically if unfinished.' },
      timezone: { type: 'string', description: 'IANA timezone for cron, runAt, or deadline (defaults to UTC).' },
      title: text,
      requirement: text,
      criteria: text,
      cwd: { type: 'string', description: 'Optional server directory explicitly requested for this task.' },
      requiresApproval: { type: 'boolean' },
      provider: {
        type: 'string',
        enum: Object.keys(assistantProviders),
        description: 'Optional executor explicitly requested by the user. Otherwise use the configured task default executor (or inherit the main turn).',
      },
      model: { type: 'string', description: 'Optional cloud model explicitly requested for this task.' },
      effort: {
        type: 'string',
        description: 'Optional reasoning effort explicitly requested for this task.',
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
  tool('manage_task', 'Change the schedule/deadline of an existing task or pause, resume or cancel it at the user’s request.', {
    taskId: text, revision: { type: 'integer' }, action: { type: 'string', enum: ['reschedule', 'pause', 'resume', 'stop'] },
    cron: text, runAt: text, deadline: text, timezone: text,
  }, ['taskId', 'revision', 'action']),
  tool('delete_task', 'Stop and remove the identified task only on explicit user request. Keep all files and artifacts. Returns a pending deletion receipt.', {
    taskId: text, revision: { type: 'integer' },
  }),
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
      reopen: { type: 'boolean', description: 'Only true when the user explicitly requests resuming a canceled task.' },
      approve: { type: 'boolean', description: 'True only when the user explicitly approves finalization.' },
    },
    ['taskId', 'revision', 'body'],
  ),
];

const reportFields = {
  eventKey: { type: 'string', description: 'Stable identifier for this occurrence. Reuse it when retrying.' },
  summary: text,
  files: { type: 'array', description: 'Known delivered files. Use absolute paths of files actually created or modified.', items: {
    type: 'object', properties: { path: text, change: { type: 'string', enum: ['created','modified'] } }, required: ['path','change'],
  } },
  artifacts: { type: 'array', items: { type: 'object', properties: { title: text, body: text }, required: ['title','body'] } },
};
const taskTools = [
  tool('notify_user', 'Report progress to the main conversation while continuing the task.', { message: text, eventKey: reportFields.eventKey }, ['message','eventKey']),
  tool('ask_user', 'Ask the user a question and wait for feedback in the main conversation.', { ...reportFields, question: text }, ['eventKey','summary','question']),
  tool('deliver_result', 'Send the finished result to the main conversation and complete the task.', { ...reportFields, digest: { type: 'string', maxLength: 400 }, approvalDecision: text }, ['eventKey','summary']),
];

function report(run: AgentRun, name: string, args: Record<string, unknown>) {
  if (!taskTools.some(entry => entry.name === name)) throw new Error('Unknown task tool.');
  const message = name === 'notify_user' ? bounded(args.message, 'message', 8000) : '';
  const key = bounded(args.eventKey ?? (message || undefined), 'eventKey', args.eventKey ? 300 : 8000);
  const id = createHash('sha256').update(JSON.stringify([run.agentSessionId, args.eventKey ? null : run.id, name, key])).digest('hex');
  return command(run.owner, 'report:' + id, args, () => {
    const task = agentService.task(run.owner, run.task);
    const finishingPausedTurn = task.status === 'paused' && run.state === 'active' && Boolean(run.submission) &&
      sessionControlService.submission(run.owner, run.session, run.submission).state === 'running';
    if (task.deletion || (task.status !== 'running' && !finishingPausedTurn)) throw new Error('This task is no longer running. Read its current state.');
    if (name === 'notify_user') return { eventId: recordTaskEvent(run, 'progress', message) };
    const question = name === 'ask_user' ? bounded(args.question, 'question', 8000) : '';
    return reportResult(run, id, { ...args, artifacts: args.artifacts ?? [],
      outcome: question ? 'waiting' : 'completed', question });
  });
}

async function invoke(run: AgentRun & { capability: string }, name: string, args: Record<string, unknown>) {
  const owner = run.owner;
  if (run.task) return report(run, name, args);
  if (name === 'list_activity_digests') return agentDigestService.list(owner,args);
  if (name === 'list_sessions') return agentSessionReader.list(owner, args);
  if (name === 'search_sessions') return agentSessionReader.search(owner, args);
  if (name === 'read_session') return agentSessionReader.read(owner, args);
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
    const cwd = args.cwd ? await agentWorkspace.resolveDirectory(args.cwd, false) : '';
    if (!liveRun(run.capability)) throw new Error('Assistant turn has ended.');
    const configuredTaskDefault = agentService.settings(owner).taskExecution ?? null;
    const baseExecution = configuredTaskDefault ?? run;
    const selection = parseExecution({ provider: args.provider, model: args.model, effort: args.effort }, baseExecution);
    if (
      configuredTaskDefault !== null
      || args.provider !== undefined
      || args.model !== undefined
      || args.effort !== undefined
    ) {
      const modelWorkspace = cwd || personalAgentDb.getWorkspacePath(owner) || undefined;
      selection.model = await sessionControlService.validateModel(
        selection.provider,
        modelWorkspace,
        selection.model || undefined,
        selection.effort,
      );
      if (!liveRun(run.capability)) throw new Error('Assistant turn has ended.');
    }
    return command(owner, run.id + ':create:' + bounded(args.title, 'title', 200), args, () =>
      agentService.create(
        owner,
        selection,
        {
          ...args,
          cwd,
        },
        run.id,
      ),
    );
  }
  const id = bounded(args.taskId, 'taskId', 80);
  if (name === 'manage_task') {
    const quote = referencedEvent(owner, parseAgentRunInput(run.input).request);
    if (quote && quote.taskId !== id) throw new Error('Select the task in the quoted message.');
    if (!['reschedule','pause','resume','stop'].includes(String(args.action))) throw new Error('Unknown task action.');
    return command(owner, run.id + ':manage:' + id + ':' + args.action, args, () => agentService.change(owner,id,args));
  }
  if (name === 'delete_task') {
    return command(owner, run.id + ':delete:' + id, args, () => {
      agentService.change(owner, id, { action: 'delete', revision: args.revision });
      return { taskId: id, deletion: 'pending' };
    });
  }
  if (name === 'reply_to_task') {
    // A newly assigned task can only receive a follow-up from a later user message.
    const quote = referencedEvent(owner, parseAgentRunInput(run.input).request);
    if (quote && (quote.taskId !== id || (quote.kind === 'question' && args.questionId !== quote.reference)))
      throw new Error('The reply must target the quoted task and its original question. Check its current state.');
    if (personalAgentDb.isTaskCreatedByRun(owner, id, run.id))
      throw new Error('This task was just accepted. Wait for a new user reply.');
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
  return personalAgentDb.findLiveRunByCapability(capability);
}

/** Resolve background reports only for the most recent agent session of this task. */
function reportingRun(token: string) {
  return personalAgentDb.findReportingRunByToken(token);
}

/**
 * Handles one authenticated personal-agent MCP JSON-RPC request in-process.
 * Used by both `agentMcpRouter` (for external OpenCode subprocesses) and the
 * composition root's in-process bridge for Codex and OpenCode host probes.
 */
export async function handleAssistantMcpJsonRpc(
  bearerToken: string,
  body: { id?: unknown; method?: unknown; params?: Record<string, unknown> } = {},
): Promise<{ status: number; payload?: { jsonrpc: '2.0'; id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } } }> {
  const run = /^[a-f0-9]{64}$/.test(bearerToken)
    ? (liveRun(bearerToken) ?? reportingRun(bearerToken))
    : undefined;
  if (!run) {
    return { status: 401 };
  }
  const { id, method, params } = body;
  if (id === undefined) {
    return { status: 202 };
  }
  const ok = (result: Record<string, unknown>) => ({ status: 200, payload: { jsonrpc: '2.0' as const, id, result } });
  if (method === 'initialize') {
    return ok({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'cloudcli-assistant', version: '1' },
    });
  }
  if (method === 'tools/list') {
    return ok({ tools: run.task ? taskTools : tools });
  }
  if (method === 'ping') {
    return ok({});
  }
  if (method === 'tools/call') {
    try {
      const meta = params?._meta as Record<string, unknown> | undefined;
      const nativeSession = meta?.['ai.opencode/sessionID'];
      if (typeof nativeSession === 'string' && nativeSession && !sessionsDb.matchesProviderSessionId(run.session, nativeSession))
        throw new Error('This tool belongs to another session.');
      const result = await invoke(run, String(params?.name ?? ''), (params?.arguments as Record<string, unknown> | undefined) ?? {});
      return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (err) {
      return ok({
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : 'Tool failed.' }],
      });
    }
  }
  return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } } };
}

/** Returns the required MCP tool names for the assistant role (`task` non-empty vs main conversation). Used by `personal-agent/index.ts`. */
export function requiredAssistantTools(task: string): readonly string[] {
  return task
    ? ['notify_user', 'ask_user', 'deliver_result']
    : ['create_task', 'list_tasks', 'get_task', 'read_artifact', 'reply_to_task', 'list_activity_digests', 'list_sessions', 'search_sessions', 'read_session'];
}
