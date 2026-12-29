import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import { rozDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { isAssistantReply, redactSessionText, type RozExecution, type RozRun, type RozStatus, type NormalizedMessage } from '@/shared/index.js';

import { parseRozNextSteps, parseRozChoices, type RozChoices } from '../../../shared/roz.js';

import { outputFileView } from './roz-paths.js';
import { recordTaskActivity, recordTaskEvent } from './roz-events.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { runObservations } from './roz-run-stats.js';
import type { RozRunUsage } from './roz-run-usage.js';
import { followups } from './roz-followups.service.js';
import { wakeRozWorker } from './roz-wake.js';
import { rozWorkspace } from './roz-workspace.js';
import {
  afterCommit,
  type RozTaskRunInput,
  rozService,
  bounded,
  isTaskRunInput,
  parseRozRunInput,
  reconcileDependentTasks,
  runCommittedTransaction,
} from './roz.service.js';

/** The worker checks queued downstream snapshots again in the enqueue transaction.
 * Do not rebuild the input or replace the user's evidence with newer deliveries. */
export function filterRetiredOutputs(context: RozTaskRunInput) {
  context.upstreamTasks = context.upstreamTasks?.map(parent => {
    if (!parent.files?.length) return parent;
    const retired = new Set<string>();
    for (const row of rozDb.listTaskOutputFiles(parent.id).reverse()) {
      const file = outputFileView(row);
      if (file.unavailable) retired.add(file.path);
      else retired.delete(file.path);
    }
    return retired.size ? { ...parent, files: parent.files.filter(file => !retired.has(file.path)) } : parent;
  });
}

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
  purpose?: unknown;
  choices?: unknown;
  nextSteps?: unknown;
  artifacts?: unknown;
  files?: unknown;
};

type ValidatedReport = {
  status: RozStatus;
  summary: string;
  digest: string;
  question: string;
  purpose: 'clarify' | 'draft';
  choices?: RozChoices;
  nextSteps?: string[];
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
  // A later reply may re-arm the gate while an answer is still running.
  // Only the human reply transaction can release a gate, never the executor's verdict.
  const approved = isTaskRunInput(input) && input.task.approval === current.approval && current.approval === 0;
  const gated = origin.role === 'executor' && isTaskRunInput(input) && input.task.approval === 1 && current.approval === 1;
  const purpose = result.purpose === undefined
    ? (result.outcome === 'completed' && gated ? 'draft' : 'clarify') : result.purpose;
  const choices = parseRozChoices(result.choices);
  const nextSteps = parseRozNextSteps(result.nextSteps);
  if (result.nextSteps !== undefined && (result.outcome !== 'completed' || !nextSteps)) {
    throw new Error('Invalid nextSteps: provide up to three unique, plain, single-line replies of at most 40 characters or omit the field.');
  }
  if ((purpose !== 'draft' && purpose !== 'clarify') ||
      (result.outcome !== 'waiting' && (result.choices !== undefined || result.purpose !== undefined)) ||
      (result.choices !== undefined && !choices) ||
      (result.purpose === 'draft' && (!gated || origin.revision !== current.revision))) {
    throw new RozError('invalidResult');
  }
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
  return { status: waiting ? 'waiting' : 'completed', summary, digest, question, purpose, choices, nextSteps, artifacts, files };
}

function persistArtifacts(origin: RozRun, reportId: string, eventId: number, artifacts: ValidatedReport['artifacts']) {
  for (const entry of artifacts) {
    const version = rozDb.insertArtifact(randomUUID(), origin.task, origin.id, reportId, eventId, entry.title, entry.body);
    afterCommit(() => {
      void rozWorkspace.writeArtifact(origin.owner, origin.task, version, entry.body).catch((error) => {
        console.warn('[Roz] Could not write artifact file:', error);
      });
    });
  }
}

function reviewComments(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 50) throw new RozError('invalidResult');
  return value.map(entry => {
    const { body, path, line } = typeof entry === 'string' ? { body: entry } : entry ?? {};
    if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) throw new RozError('invalidResult');
    return {
      body: bounded(body, 'body', 8000),
      ...(path !== undefined && { path: bounded(path, 'path', 4096) }),
      ...(line !== undefined && { line }),
    };
  });
}

/** MCP applies one role transition, its timeline record and successor inside the receipt transaction. */
export function reviewResult(run: RozRun, id: string, action: string, args: Record<string, unknown>, reviewer?: RozExecution) {
  const task = rozService.task(run.owner, run.task);
  rozDb.writable(run.owner,task.originThreadId ?? null);
  if (rozDb.getRunReportedFlag(run.id) ||
      (action === 'request_review') === (run.role === 'reviewer')) throw new RozError('invalidResult');
  // A newer reply may have disabled review. Retire stale turns before checking
  // the current policy or escalating an exhausted budget.
  const conflict = rozService.reviewConflict(run, task);
  if (conflict) {
    if (action === 'approve_review') throw new RozError(conflict, 409);
    if (action === 'request_review') rozDb.cancelPendingReviews(run.task);
    rozDb.markRunReported(run.id);
    rozService.continueReview(run.owner, run.task);
    return { status: 'superseded', reason: conflict, message: rozStrings()[conflict] };
  }
  const policy = task.reviewPolicy;
  if (!policy?.enabled) throw new RozError('invalidResult');
  const strings = rozStrings(run.owner);
  const report = { summary: args.summary, artifacts: args.artifacts ?? [], outcome: 'waiting' };
  if (action === 'escalate_to_user' || (action === 'request_review' && policy.round >= policy.maxRounds)) {
    const question = action === 'escalate_to_user' ? bounded(args.question, 'question', 8000) : strings.reviewLimit;
    return reportResult(run, id, { ...report, question }, 'escalation');
  }
  if (action !== 'request_review' && action !== 'request_changes' && action !== 'approve_review')
    throw new RozError('invalidResult');
  const { summary, artifacts } = validateReport(run, report);
  const comments = action === 'request_changes' ? reviewComments(args.comments) : undefined;
  const note = action === 'approve_review' ? bounded(args.note, 'note', 8000, true) : undefined;
  const reviewing = action === 'request_review';
  if (reviewing) rozDb.advanceReview(run.owner, run.task);
  const round = policy.round + Number(reviewing);
  const label = reviewing ? strings.reviewerRole : comments ? strings.reviewChanges : strings.reviewApproved;
  // The summary is the human-readable verdict. Structured comments go to the executor, not a second list.
  const eventId = recordTaskActivity(run, '**' + label + ' ' + round + '/' + policy.maxRounds + '**\n\n' + summary);
  // The task message anchors the receipt and artifacts, but must never advance the main conversation cursor.
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
  persistArtifacts(run, id, eventId, artifacts);
  rozDb.markRunReported(run.id);
  const request = reviewing
    ? 'Independently review this round against task.requirement, task.criteria and reviewPolicy.focus. Read only; return one verdict.'
    : comments
      ? 'Independently evaluate every review comment. Fix valid issues and explain each disagreement. Verify, then request_review again before deployment.'
      : task.sensorBound
        ? 'Review approved. Continue authorized work on this batch. Respect human approval requirements and use notify_user, never deliver_result.'
        : 'Review approved. Continue the original requirement, including authorized deployment and acceptance, then deliver_result. Respect separate human approval requirements.';
  const next = rozService.queueReviewTurn(run.owner, run.task, request, {
    action, sourceRun: run.id, summary, artifacts, comments, note,
  }, reviewer);
  return { eventId, round, ...next };
}

/** Apply a model's explicit task report in the MCP command receipt transaction. */
export function reportResult(origin: RozRun, reportId: string, result: Record<string, unknown>, reviewQuestion: boolean | 'escalation' = false) {
  const escalation = reviewQuestion === 'escalation';
  rozDb.taskOrigin(origin.owner,origin.task);
  if (origin.role !== 'reviewer' && result.outcome === 'completed' && rozDb.getTask(origin.owner, origin.task)?.sensorBound)
    throw new Error('Sensor subscriptions stay open. Use notify_user or ask_user instead of deliver_result.');
  const validated = validateReport(origin, result);
  const { status, summary, artifacts, files } = validated;

  rozDb.markRunReported(origin.id);
  const current = rozService.task(origin.owner, origin.task);
  if (current.reviewPolicy) rozDb.cancelPendingReviews(origin.task);
  const queued = rozDb.hasRunInState({ task: origin.task, state: 'queued' });
  // Only surviving queued work counts. An in-flight delivery is then progress, never
  // a draft the user could approve for the next stage. Preserve explicit ask_user prompts.
  const question = queued && result.outcome === 'completed' ? '' : validated.question;
  const paused = current.status === 'paused';
  const next = paused && (queued || question) ? 'paused' : reviewQuestion && question ? 'waiting' : queued ? 'queued' : status;
  // A superseded delivery is progress. The queued reply owns this revision
  // and must still be able to request review after it takes over.
  rozDb.updateTaskReport(origin.task, next, summary, Date.now(), validated.digest, !queued || Boolean(question));

  const finalDelivery = result.outcome === 'completed' && next === 'completed' && !question && !queued && !paused;
  let eventId: number;
  if (queued && !question) {
    rozDb.cancelPendingInteractions(origin.task);
    eventId = recordTaskEvent(origin, 'progress', summary, reportId);
  } else {
    const summaryMessageId = rozDb.insertMessage(origin.owner, origin.task, 'assistant', summary);
    const body = !question || summary.includes(question) ? summary
      : question.includes(summary) ? question : summary + '\n\n' + question;
    const steps = finalDelivery && !current.questionId && origin.role === 'executor' && validated.nextSteps?.length
      ? JSON.stringify({ version: 1, revision: current.revision + 1, items: validated.nextSteps }) : undefined;
    eventId = recordTaskEvent(origin, question ? 'question' : 'delivery', body, reportId, Date.now(), question || summary, steps);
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
        payloadJson: JSON.stringify({
          summaryMessageId, ...(reviewQuestion && { source: 'review' }),
          ...(!escalation && origin.role === 'executor' && { form: {
            version: 1, sourceRevision: origin.revision, purpose: validated.purpose, choices: validated.choices,
          } }),
          ...(escalation && { escalation: true }),
        }),
      });
    }
  }

  persistArtifacts(origin, reportId, eventId, artifacts);
  if (files) {
    for (const file of files) {
      rozDb.upsertOutputFile(origin.task, origin.id, reportId, eventId, file.path, file.change);
    }
  }
  if (next === 'completed') reconcileDependentTasks(origin.owner, origin.task);
  const eligible = result.decision !== undefined && finalDelivery;
  return {
    eventId, status: next,
    ...(eligible && { followupEffect: followups.capture(origin, current, eventId, result.decision) }),
  };
}

// Only the first diagnostic line belongs in the question and its notification preview.
// Redact before clipping so a truncated credential cannot escape matching.
function reviewFailureQuestion(owner: number, output: string, reported: boolean) {
  const strings = rozStrings(owner);
  const reason = redactSessionText(stripVTControlCharacters(output).trim().split(/[\r\n\u2028\u2029]/, 1)[0])
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|credential)s?["']?\s*[:=].*$/i, '[REDACTED]')
    .replace(/--(?:token|password|api-key|secret)\s+.*$/i, '[REDACTED]')
    .replace(/\b(?:basic|bearer)\s+\S+|[\w.-]{32,}/gi, '[REDACTED]')
    .replace(/(["'\x60])(?:[a-z]:|~|\.\.?)?[\\/].*?\1/gi, '[…]')
    // An unquoted path may contain spaces; its end cannot be inferred safely.
    .replace(/(?:\w+:\/\/|[a-z]:[\\/]|(?:~|\.\.?)?[\\/]).*$/i, '[…]')
    .replace(/\s+/g, ' ').trim();
  if (!reason && reported) return strings.reviewFailed;
  const question = strings.reviewFailed + ' ' + (reason || strings.reviewMissingVerdict);
  return question.length <= 240 ? question : question.slice(0, 239).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/** The worker reconciles each durable submission exactly once, including after a process restart. */
export function settle(
  run: RozRun,
  state: RozRun['state'],
  output: string,
  usage?: RozRunUsage,
  reviewReplies?: NormalizedMessage[],
) {
  runCommittedTransaction(() => {
    // Recheck inside the settlement transaction: a late receipt may have won the race.
    if (state === 'succeeded' && run.task && rozDb.needsExecutorReport(run.id)) {
      state = 'failed';
      output = `${rozStrings(run.owner).failed} [ROZ_MISSING_REPORT]`;
    }
    const superseded = run.role === 'reviewer' && rozDb.isSupersededReviewer(run.id);
    if (superseded) {
      state = 'cancelled';
      output = '';
    }
    const ok = state === 'succeeded';
    const ending = rozDb.isRunEndRequested(run.id);
    const stats = run.task && state !== 'cancelled' && state !== 'interrupted'
      ? runObservations.peek(run) : undefined;
    if (!rozDb.settleActiveRun(run.id, state, ok ? '' : output, usage, stats)) return;
    if (run.task) afterCommit(() => runObservations.release(run));
    if (!run.task) {
      const threadId = rozDb.bindingThread(run.owner,run.rozSessionId);
      const eventId = rozDb.insertMessage(run.owner, '', ok ? 'assistant' : 'error', output, '', run.id,threadId);
      if (ok) {
        const input = parseRozRunInput(run.input);
        const maxId = !input.task && input.taskUpdates?.maxInjectedEventId;
        if (maxId && Number.isSafeInteger(maxId)) rozDb.advanceMainTaskCursor(run.owner, run.rozSessionId, maxId);
        afterCommit(() => broadcastToConnectedClients(JSON.stringify({
          kind: 'roz_main_turn_settled', threadId, sessionId: run.session, eventId,
        }), run.owner));
      }
      return;
    }
    const current = rozService.task(run.owner, run.task);
    if (current.deletion) {
      if (state === 'interrupted' || state === 'failed') {
        recordTaskEvent(run,'issue',output);
        rozDb.failTaskDeletion(run.task, output, Date.now());
      }
      return;
    }
    if (rozDb.hasQueuedSuccessor(run)) afterCommit(wakeRozWorker);
    if (superseded && current.status !== 'stopping') return;
    const reported = rozDb.getRunReportedFlag(run.id);
    if (run.role === 'reviewer' && (!reported || !ok) && current.status !== 'stopping') {
      // Even an acknowledged approval cannot survive an interrupted reviewer.
      // Preserve an existing escalation and never dispatch its queued release.
      rozDb.cancelReviewHandoff(run);
      // A superseded verdict is not a reviewer crash. Never turn a user's
      // queued reply into a blocked task or replace an outstanding question.
      if (rozService.reviewConflict(run, current)) {
        rozService.continueReview(run.owner, run.task);
        return;
      }
      const diagnostic = !reported && reviewReplies
        ? rozOutputParts(reviewReplies).reverse().find(text => text.trim()) ?? output
        : output;
      const question = reviewFailureQuestion(run.owner, diagnostic, Boolean(reported));
      reportResult(run, 'failed-review:' + run.id, { outcome: 'waiting', summary: question, question, artifacts: [] }, 'escalation');
      return;
    }
    if (reported && current.status !== 'stopping') {
      // A delivery can precede the executor's actual exit. Only now is its run no longer active.
      reconcileDependentTasks(run.owner, run.task);
      return;
    }
    let status: RozStatus = state === 'interrupted' ? 'interrupted' : 'failed';
    const summary = output;
    if (current.status === 'stopping') {
      status = state === 'interrupted' ? 'interrupted' : ending ? 'completed' : 'stopped';
    } else if (ok) {
      // Quiet checks leave no event, so the last failure can predate several successes.
      if (current.trackingCron && current.summary && run.role === 'executor' &&
          rozDb.hasFailureSummary(run.owner, run.task, current.summary)) {
        rozDb.updateTaskSummary(run.owner, run.task, '', Date.now());
        afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
      }
      return;
    }
    const outcome = status;
    // Fail the occurrence, not the recurring schedule. Do not strand an already queued reply.
    if ((status === 'failed' || (status === 'interrupted' && current.status !== 'stopping')) && rozDb.hasQueuedSuccessor(run)) {
      // The successor owns the revision; incrementing it here invalidates its review snapshot.
      recordTaskEvent(run, 'issue', summary);
      return;
    }
    if (status === 'failed' && current.trackingCron) status = 'running';
    if (current.status === 'paused') status = 'paused';
    rozDb.cancelPendingInteractions(run.task);
    rozDb.updateTaskReport(run.task, status, summary, Date.now());
    if (['failed', 'interrupted'].includes(outcome)) recordTaskEvent(run, 'issue', summary);
    else afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
    rozDb.insertMessage(run.owner, run.task, ok ? 'assistant' : 'system', summary);
    reconcileDependentTasks(run.owner, run.task);
  });
}
