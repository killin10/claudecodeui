import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { AgentRun, AgentStatus, NormalizedMessage } from '@/shared/index.js';

import { recordTaskEvent } from './agent-events.js';
import { AssistantError, assistantStrings } from './agent-i18n.js';
import { agentWorkspace } from './agent-workspace.js';
import {
  afterCommit,
  agentService,
  bounded,
  isTaskRunInput,
  parseAgentRunInput,
  runCommittedTransaction,
} from './agent.service.js';

/** OpenCode emits cumulative snapshots per native part. Replace snapshots and preserve part order. */
function assistantParts(events: NormalizedMessage[]) {
  const parts = new Map<string, string>();
  for (const item of events) {
    if (item.kind === 'text' && item.role === 'assistant' && !item.parentToolUseId && !item.isCompactSummary)
      parts.set(item.id, item.content ?? '');
  }
  return [...parts.values()];
}

/** The worker requires complete, nonempty text before persisting a final answer. */
export function assistantText(events: NormalizedMessage[], taskResult = false) {
  if (events.some((item) => item.kind === 'history_truncated'))
    throw new AssistantError('truncated');
  const parts = assistantParts(events);
  // Tool-using turns can announce a file read before returning the structured deliverable.
  // Only the final native assistant part can supersede the combined output as a result.
  const final = parts.at(-1)?.trim();
  const output = taskResult && final ? final : parts.join('\n');
  return bounded(output, 'assistant output', 180000);
}

type ReportPayload = {
  outcome?: unknown;
  summary?: unknown;
  question?: unknown;
  approvalDecision?: unknown;
  artifacts?: unknown;
  files?: unknown;
};

type ValidatedReport = {
  status: AgentStatus;
  summary: string;
  question: string;
  artifacts: Array<{ title: string; body: string }>;
  files: Array<{ path: string; change: 'created' | 'modified' }> | null;
};

function validateReport(origin: AgentRun, result: ReportPayload): ValidatedReport {
  if (
    !result || (result.outcome !== 'waiting' && result.outcome !== 'completed') ||
    !Array.isArray(result.artifacts) ||
    result.artifacts.length > 10
  ) {
    throw new AssistantError('invalidResult');
  }
  const summary = bounded(result.summary, 'summary', 8000);
  const current = agentService.task(origin.owner, origin.task);
  const input = parseAgentRunInput(origin.input);
  const approved =
    (current.approval === 0 && isTaskRunInput(input) && input.task.approval === 0) ||
    (Boolean(input.approvalQuestion) && result.approvalDecision === 'approved');
  const waiting = result.outcome === 'waiting' || !approved;
  const question = waiting ? bounded(result.question || assistantStrings(origin.owner).reviewDraft, 'question', 8000) : '';
  const artifacts: Array<{ title: string; body: string }> = [];
  for (const entry of result.artifacts) {
    if (!entry || typeof entry !== 'object') throw new AssistantError('invalidResult');
    const title = bounded((entry as Record<string, unknown>).title, 'artifact title', 300);
    const body = bounded((entry as Record<string, unknown>).body, 'artifact', 120000);
    artifacts.push({ title, body });
  }
  let files: Array<{ path: string; change: 'created' | 'modified' }> | null = null;
  if (result.files !== undefined) {
    if (!Array.isArray(result.files) || result.files.length > 100) throw new AssistantError('invalidResult');
    files = [];
    for (const file of result.files) {
      const location = bounded(file?.path, 'path', 4096);
      if (!path.isAbsolute(location) || (file.change !== 'created' && file.change !== 'modified'))
        throw new AssistantError('invalidResult');
      files.push({ path: location, change: file.change });
    }
  }
  return { status: waiting ? 'waiting' : 'completed', summary, question, artifacts, files };
}

/** Apply a model's explicit task report in the MCP command receipt transaction. */
export function reportResult(origin: AgentRun, reportId: string, result: Record<string, unknown>) {
  const validated = validateReport(origin, result);
  const { status, summary, question, artifacts, files } = validated;

  personalAgentDb.markRunReported(origin.id);
  const queued = personalAgentDb.hasRunInState({ task: origin.task, state: 'queued' });
  const paused = agentService.task(origin.owner, origin.task).status === 'paused';
  const next = paused && (queued || question) ? 'paused' : queued ? 'queued' : status;
  personalAgentDb.updateTaskReport(origin.task, next, summary, Date.now());

  let eventId: number;
  if (queued && !question) {
    personalAgentDb.cancelPendingInteractions(origin.task);
    eventId = recordTaskEvent(origin, 'progress', summary, reportId);
  } else {
    personalAgentDb.insertMessage(origin.owner, origin.task, 'assistant', summary);
    eventId = recordTaskEvent(origin, question ? 'question' : 'delivery', question || summary, reportId);
    if (files !== null) personalAgentDb.markMessageFilesReported(eventId);
    personalAgentDb.cancelPendingInteractions(origin.task);
    if (question) {
      personalAgentDb.createInteraction({
        id: randomUUID(),
        owner: origin.owner,
        taskId: origin.task,
        runId: origin.id,
        timelineEntryId: eventId,
        kind: 'question',
        prompt: question,
      });
    }
  }

  for (const entry of artifacts) {
    const version = personalAgentDb.insertArtifact(randomUUID(), origin.task, origin.id, reportId, eventId, entry.title, entry.body);
    afterCommit(() => {
      void agentWorkspace.writeArtifact(origin.owner, origin.task, version, entry.body).catch((error) => {
        console.warn('[Assistant] Could not write artifact file:', error);
      });
    });
  }
  if (files) {
    for (const file of files) {
      personalAgentDb.upsertOutputFile(origin.task, origin.id, reportId, eventId, file.path, file.change);
    }
  }
  return { eventId, status: next };
}

/** Token usage and cost metrics extracted from a provider's token budget or usage snapshot. Used by `agent-worker.ts` and `agent-session.ts`. */
export type AgentRunUsage = {
  tokensUsed: number | null;
  costUsd: number | null;
};

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Extract normalized `(tokensUsed, costUsd)` from a provider `tokenBudget` or `TokenUsageResult` object. Used by `agent-worker.ts` and `agent-session.ts`. */
export function extractRunUsage(raw: unknown): AgentRunUsage {
  if (!raw || typeof raw !== 'object') return { tokensUsed: null, costUsd: null };
  const record = raw as Record<string, unknown>;
  const cumulative =
    record.cumulative && typeof record.cumulative === 'object'
      ? (record.cumulative as Record<string, unknown>)
      : undefined;
  const directUsed = readFiniteNumber(record.used);
  const cumulativeUsed = readFiniteNumber(cumulative?.used);
  const tokensUsed =
    directUsed != null && directUsed > 0
      ? Math.round(directUsed)
      : cumulativeUsed != null && cumulativeUsed > 0
        ? Math.round(cumulativeUsed)
        : null;
  const directCost =
    readFiniteNumber(record.costUsd)
    ?? readFiniteNumber(record.cost)
    ?? readFiniteNumber(cumulative?.cost);
  const costUsd = directCost != null && directCost >= 0 ? directCost : null;
  return { tokensUsed, costUsd };
}

/** The worker reconciles each durable submission exactly once, including after a process restart. */
export function settle(
  run: AgentRun,
  state: AgentRun['state'],
  output: string,
  usage?: AgentRunUsage,
) {
  runCommittedTransaction(() => {
    const ok = state === 'succeeded';
    const ending = personalAgentDb.isRunEndRequested(run.id);
    if (!personalAgentDb.settleActiveRun(run.id, state, ok ? '' : output, usage)) return;
    if (!run.task) {
      personalAgentDb.insertMessage(run.owner, '', ok ? 'assistant' : 'error', output);
      return;
    }
    const current = agentService.task(run.owner, run.task);
    if (current.deletion) {
      if (state === 'interrupted' || state === 'failed')
        personalAgentDb.failTaskDeletion(run.task, output, Date.now());
      return;
    }
    if (personalAgentDb.getRunReportedFlag(run.id) && current.status !== 'stopping') return;
    let status: AgentStatus = state === 'interrupted' ? 'interrupted' : 'failed';
    const summary = output;
    if (current.status === 'stopping') {
      status = state === 'interrupted' ? 'interrupted' : ending ? 'completed' : 'stopped';
    } else if (ok) {
      // Task runs report progress, questions, and deliverables via scoped MCP tools
      // (including asynchronous follow-up reports after the initial turn ends).
      return;
    }
    const outcome = status;
    if (current.status === 'paused') status = 'paused';
    personalAgentDb.cancelPendingInteractions(run.task);
    personalAgentDb.updateTaskReport(run.task, status, summary, Date.now());
    if (['failed', 'interrupted'].includes(outcome)) recordTaskEvent(run, 'issue', summary);
    else afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
    personalAgentDb.insertMessage(run.owner, run.task, ok ? 'assistant' : 'system', summary);
  });
}
