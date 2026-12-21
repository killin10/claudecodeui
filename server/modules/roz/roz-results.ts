import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { rozDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { isAssistantReply, type RozRun, type RozStatus, type NormalizedMessage } from '@/shared/index.js';

import { recordTaskEvent } from './roz-events.js';
import { RozError, rozStrings } from './roz-i18n.js';
import type { RozRunUsage } from './roz-run-usage.js';
import { rozWorkspace } from './roz-workspace.js';
import {
  afterCommit,
  rozService,
  bounded,
  isTaskRunInput,
  parseRozRunInput,
  reconcileDependentTasks,
  runCommittedTransaction,
} from './roz.service.js';

/** OpenCode emits cumulative snapshots per native part. Replace snapshots and preserve part order. */
function rozOutputParts(events: NormalizedMessage[]) {
  const parts = new Map<string, string>();
  for (const item of events) {
    if (isAssistantReply(item)) parts.set(item.id, item.content ?? '');
  }
  return [...parts.values()];
}

/** The worker requires complete, nonempty text before persisting a final answer. */
export function rozOutputText(events: NormalizedMessage[], taskResult = false) {
  if (events.some((item) => item.kind === 'history_truncated'))
    throw new RozError('truncated');
  const parts = rozOutputParts(events);
  // Tool-using turns can announce a file read before returning the structured deliverable.
  // Only the final native assistant part can supersede the combined output as a result.
  const final = parts.at(-1)?.trim();
  const output = taskResult && final ? final : parts.join('\n');
  return bounded(output, 'assistant output', 180000);
}

type ReportPayload = {
  outcome?: unknown;
  summary?: unknown;
  digest?: unknown;
  question?: unknown;
  approvalDecision?: unknown;
  artifacts?: unknown;
  files?: unknown;
};

type ValidatedReport = {
  status: RozStatus;
  summary: string;
  digest: string;
  question: string;
  artifacts: Array<{ title: string; body: string }>;
  files: Array<{ path: string; change: 'created' | 'modified' }> | null;
};

function validateReport(origin: RozRun, result: ReportPayload): ValidatedReport {
  if (
    !result || (result.outcome !== 'waiting' && result.outcome !== 'completed') ||
    !Array.isArray(result.artifacts) ||
    result.artifacts.length > 10
  ) {
    throw new RozError('invalidResult');
  }
  const summary = bounded(result.summary, 'summary', 8000);
  const digest = bounded(result.digest, 'digest', 400, true);
  const current = rozService.task(origin.owner, origin.task);
  const input = parseRozRunInput(origin.input);
  const approved =
    (current.approval === 0 && isTaskRunInput(input) && input.task.approval === 0) ||
    (Boolean(input.approvalQuestion) && result.approvalDecision === 'approved');
  const waiting = result.outcome === 'waiting' || !approved;
  const question = waiting ? bounded(result.question || rozStrings(origin.owner).reviewDraft, 'question', 8000) : '';
  const artifacts: Array<{ title: string; body: string }> = [];
  for (const entry of result.artifacts) {
    if (!entry || typeof entry !== 'object') throw new RozError('invalidResult');
    const title = bounded((entry as Record<string, unknown>).title, 'artifact title', 300);
    const body = bounded((entry as Record<string, unknown>).body, 'artifact', 120000);
    artifacts.push({ title, body });
  }
  let files: Array<{ path: string; change: 'created' | 'modified' }> | null = null;
  if (result.files !== undefined) {
    if (!Array.isArray(result.files) || result.files.length > 100) throw new RozError('invalidResult');
    files = [];
    for (const file of result.files) {
      const location = bounded(file?.path, 'path', 4096);
      if (!path.isAbsolute(location) || (file.change !== 'created' && file.change !== 'modified'))
        throw new RozError('invalidResult');
      files.push({ path: location, change: file.change });
    }
  }
  return { status: waiting ? 'waiting' : 'completed', summary, digest, question, artifacts, files };
}

/** Apply a model's explicit task report in the MCP command receipt transaction. */
export function reportResult(origin: RozRun, reportId: string, result: Record<string, unknown>) {
  const validated = validateReport(origin, result);
  const { status, summary, question, artifacts, files } = validated;

  rozDb.markRunReported(origin.id);
  const queued = rozDb.hasRunInState({ task: origin.task, state: 'queued' });
  const paused = rozService.task(origin.owner, origin.task).status === 'paused';
  const next = paused && (queued || question) ? 'paused' : queued ? 'queued' : status;
  rozDb.updateTaskReport(origin.task, next, summary, Date.now(), validated.digest);

  let eventId: number;
  if (queued && !question) {
    rozDb.cancelPendingInteractions(origin.task);
    eventId = recordTaskEvent(origin, 'progress', summary, reportId);
  } else {
    rozDb.insertMessage(origin.owner, origin.task, 'assistant', summary);
    eventId = recordTaskEvent(origin, question ? 'question' : 'delivery', question || summary, reportId);
    if (files !== null) rozDb.markMessageFilesReported(eventId);
    rozDb.cancelPendingInteractions(origin.task);
    if (question) {
      rozDb.createInteraction({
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
    const version = rozDb.insertArtifact(randomUUID(), origin.task, origin.id, reportId, eventId, entry.title, entry.body);
    afterCommit(() => {
      void rozWorkspace.writeArtifact(origin.owner, origin.task, version, entry.body).catch((error) => {
        console.warn('[Roz] Could not write artifact file:', error);
      });
    });
  }
  if (files) {
    for (const file of files) {
      rozDb.upsertOutputFile(origin.task, origin.id, reportId, eventId, file.path, file.change);
    }
  }
  if (next === 'completed') reconcileDependentTasks(origin.owner, origin.task);
  return { eventId, status: next };
}

/** The worker reconciles each durable submission exactly once, including after a process restart. */
export function settle(
  run: RozRun,
  state: RozRun['state'],
  output: string,
  usage?: RozRunUsage,
) {
  runCommittedTransaction(() => {
    const ok = state === 'succeeded';
    const ending = rozDb.isRunEndRequested(run.id);
    if (!rozDb.settleActiveRun(run.id, state, ok ? '' : output, usage)) return;
    if (!run.task) {
      const eventId = rozDb.insertMessage(run.owner, '', ok ? 'assistant' : 'error', output, '', run.id);
      if (ok) afterCommit(() => broadcastToConnectedClients(JSON.stringify({
        kind: 'roz_main_turn_settled', sessionId: run.session, eventId,
      }), run.owner));
      return;
    }
    const current = rozService.task(run.owner, run.task);
    if (current.deletion) {
      if (state === 'interrupted' || state === 'failed')
        rozDb.failTaskDeletion(run.task, output, Date.now());
      return;
    }
    if (rozDb.getRunReportedFlag(run.id) && current.status !== 'stopping') {
      // A delivery can precede the executor's actual exit. Only now is its run no longer active.
      reconcileDependentTasks(run.owner, run.task);
      return;
    }
    let status: RozStatus = state === 'interrupted' ? 'interrupted' : 'failed';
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
    rozDb.cancelPendingInteractions(run.task);
    rozDb.updateTaskReport(run.task, status, summary, Date.now());
    if (['failed', 'interrupted'].includes(outcome)) recordTaskEvent(run, 'issue', summary);
    else afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
    rozDb.insertMessage(run.owner, run.task, ok ? 'assistant' : 'system', summary);
    reconcileDependentTasks(run.owner, run.task);
  });
}
