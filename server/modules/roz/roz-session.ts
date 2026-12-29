import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { isRozWorktree, rozDb, projectsDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { isProviderNativeHistoryAvailable, providerModelsService } from '@/modules/providers/index.js';
import { createSubmissionResult, sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients, chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError, dispatchIdentity, isOwnerScopedProvider } from '@/shared/index.js';
import type { RozExecution, ProviderRuntimeWriter, SessionSubmission } from '@/shared/index.js';

import { sensorSnapshotIntact } from './roz-sensor.js';
import { settle } from './roz-results.js';
import { rozThreads } from './roz-threads.service.js';
import { requireReadyWorktree } from './roz-worktree.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { mainTaskContext, matchesDeliveryReply, quotedMessage } from './roz-events.js';
import { extractRunUsage, type RozRunUsage } from './roz-run-usage.js';
import { wakeRozWorker } from './roz-wake.js';
import { isTaskRunInput, parseRozRunInput, rozService, runCommittedTransaction, serializeRozRunInput } from './roz.service.js';
import { ensureRozRuntimeDefaults } from './roz-runtime-interceptor.js';

function initialSessionTitle(owner: number, rozSessionId: string): string | undefined {
  // The persisted creation receipt is also used when resuming pre-Roz sessions.
  const receipt = sessionControlDb.receipt(owner, 'create', 'roz.' + rozSessionId);
  return receipt ? JSON.parse(receipt.response).title : undefined;
}

/** Used by Notifications for main conversations only; task and manually edited titles remain session-owned. */
export function rozNotificationTitle(owner: number, sessionId: string, provider: string) {
  const binding = rozDb.findMainRozSessionByRuntimeId(sessionId, owner);
  if (!binding || binding.provider !== provider) return null;
  if (binding.threadId) return rozDb.thread(owner,binding.threadId).title;
  const stored = sessionsDb.getSessionName(sessionId, provider);
  if (stored && stored !== initialSessionTitle(owner, binding.id)) return stored;
  return rozService.displayName(owner);
}

/** Worker and interactive entry share an idempotent allocation per Roz session generation. */
export async function ensureRuntimeSession(owner: number, id: string) {
  const rozSession = rozDb.getRozSessionForEnsure(owner, id);
  if (!rozSession) throw new Error(rozStrings(owner).denied);
  const thread = !rozSession.task ? rozDb.writable(owner,rozDb.bindingThread(owner,id)) : undefined;
  const task = rozSession.task && rozService.task(owner, rozSession.task);
  if (task && task.worktree) requireReadyWorktree(task, rozSession.directory);
  else if (isRozWorktree(rozSession.directory)) throw new Error('Worktree 缺少任务记录。');
  else if (!rozSession.session) await mkdir(rozSession.directory, { recursive: true, mode: 0o700 });
  if (rozSession.session) return rozSession.session;
  // Owner-scoped providers accept only registered projects. This path came from the binding.
  if (isOwnerScopedProvider(rozSession.provider) && !projectsDb.getProjectPath(rozSession.directory)) {
    projectsDb.createProjectPath(rozSession.directory);
  }
  const token = 'roz.' + id;
  // A retry must use the original creation title even if the owner has since changed language or Roz name.
  const previousTitle = initialSessionTitle(owner, id);
  const title = previousTitle ?? (rozSession.task
    ? rozService.task(owner, rozSession.task).title
    : rozService.displayName(owner));
  // Persist ownership before the session service can publish a sidebar event in a shared project.
  const attach = (sessionId: string) => {
    if (thread) {
      rozDb.writable(owner,thread.id,thread.version);
      const latest = rozDb.findLatestRozSession(owner,'','executor',thread.id);
      if (!latest?.isCurrent || latest.id!==id || rozDb.isWorkspaceMoving(owner)) throw new RozError('taskChanged',409);
    }
    rozDb.attachRuntimeSession(id,sessionId);
  };
  const created = await sessionControlService.create(owner, {
    provider: rozSession.provider,
    effort: rozSession.effort || undefined,
    model: rozSession.model || undefined,
    projectPath: rozSession.directory,
    title,
    permissionMode: rozSession.permissionMode,
    clientToken: token,
  }, attach);
  if (previousTitle !== undefined) attach(created.sessionId);
  if (!rozSession.task) {
    broadcastToConnectedClients(JSON.stringify({ kind: 'roz_session_bound',threadId:thread?.id ?? null,sessionId:created.sessionId }), owner);
  }
  return created.sessionId;
}

/** Resolve an owner's default model through the selected executor's own catalog. */
async function defaultExecution(owner: number): Promise<RozExecution> {
  const { provider, model, effort, permissionMode } = rozService.settings(owner);
  const workspacePath = rozDb.getWorkspacePath(owner)?.trim() || undefined;
  return {
    provider,
    permissionMode,
    effort,
    model: model || (await providerModelsService.getProviderModels(provider, workspacePath)).DEFAULT,
  };
}

const opening = new Map<number,number>();

/** The migrator waits for session creation to finish attaching its runtime session before switching cwd. */
export function openingRozSession(owner: number) {
  return opening.has(owner);
}

/** Opens the current executor session generation, including sessions created by earlier releases. */
export async function openRozSession(owner:number,threadId: string|null = null) {
  opening.set(owner,(opening.get(owner) ?? 0) + 1);
  try { return await openSession(owner,threadId); }
  finally {
    const remaining = opening.get(owner)! - 1;
    if (remaining) opening.set(owner,remaining);
    else opening.delete(owner);
  }
}

async function openSession(owner: number,threadId: string|null) {
  const version = rozDb.writable(owner,threadId)?.version;
  const selection = await defaultExecution(owner);
  if (rozDb.isWorkspaceMoving(owner)) {
    if (threadId) throw new RozError('workspaceBusy',409);
    const active = rozDb.getLatestActiveMainRun(owner);
    if (!active) throw new Error(rozStrings(owner).workspaceBusy);
    const { session, rozSessionId, ...execution } = active;
    return { sessionId: session, initialTitle: initialSessionTitle(owner, rozSessionId), execution };
  }
  const id = runCommittedTransaction(() => {
    rozDb.writable(owner,threadId,version);
    const previous = rozDb.findLatestRozSession(owner,'','executor',threadId);
    if (previous?.isCurrent && rozDb.hasRunInState({owner,task:'',threadId,state:'active'}) &&
        rozDb.getRozSessionRuntimeId(previous.id)) return previous.id;
    let key = rozService.ensureRozSession(owner, '', selection,false,undefined,'executor',threadId);
    const existingSession = rozDb.getRozSessionRuntimeId(key);
    if (existingSession) {
      const session = sessionsDb.getSessionById(existingSession);
      if (
        !session ||
        session.isArchived ||
        !isProviderNativeHistoryAvailable(session.provider, session.provider_session_id)
      ) {
        key = rozService.ensureRozSession(owner, '', selection,true,undefined,'executor',threadId);
      }
    }
    return key;
  });
  const sessionId = await ensureRuntimeSession(owner, id);
  rozDb.writable(owner,threadId,version);
  const current = rozDb.findLatestRozSession(owner,'','executor',threadId);
  if (!current?.isCurrent || current.id!==id || rozDb.isWorkspaceMoving(owner)) throw new RozError('taskChanged',409);
  if (rozDb.hasRunInState({owner,task:'',threadId,state:'active'})) {
    const {provider,model,permissionMode,effort} = current;
    return {sessionId,execution:{provider,model,permissionMode,effort},initialTitle:initialSessionTitle(owner,id)};
  }
  const row = sessionsDb.getSessionById(sessionId);
  if (!row || row.isArchived) throw new RozError('denied',404);
  if (row && (row.effort || '') !== selection.effort)
    sessionsDb.setSessionEffort(sessionId, selection.effort);
  if (row && row.permission_mode !== selection.permissionMode)
    sessionsDb.setSessionPermissionMode(sessionId, selection.permissionMode);
  // Preserve user renames while allowing the workspace to translate the generated session title live.
  return { sessionId, execution: selection, initialTitle: initialSessionTitle(owner, id) };
}

/** Session restart recovery calls this inside the transaction that consumes the native session marker. */
export function resumeRozRun(session: string, instruction: string, hasNativeHistory = true) {
  const run = rozDb.findResumableRun(session);
  if (!run) return;
  if (run.task && (!sensorSnapshotIntact(run.id, run.input) || (!hasNativeHistory && rozDb.sensorKeys(run.id).length))) {
    settle(run, 'interrupted', 'Sensor 上下文不完整，请核对原运行。');
    return;
  }
  if (!hasNativeHistory && run.role !== 'reviewer') return;

  const { owner } = run;
  let threadId: string | null;
  try {
    threadId = run.task ? rozDb.taskOrigin(owner, run.task) : rozDb.bindingThread(owner, run.rozSessionId);
    if (threadId) rozDb.checkSideSlot(owner, threadId, !!run.task, run.id);
  } catch (error) {
    // A scope conflict is terminal for this attempt. Throwing would roll back consumption of
    // the restart marker, hiding the active reservation from the worker indefinitely.
    if (!(error instanceof AppError) || error.statusCode !== 409) throw error;
    if (run.task && error.code === 'SIDE_BUSY') {
      // Unlike a queued successor, an excess task may have no other run to take over its status.
      settle(run, 'interrupted', rozStrings(owner).interrupted);
    } else {
      rozDb.markRunInterrupted(run.id);
    }
    return;
  }
  const input = parseRozRunInput(run.input);
  if (run.role === 'reviewer') {
    if (!sessionsDb.getSessionById(session)?.resume_after_restart || !isTaskRunInput(input)) return;
    const current = rozService.task(owner, run.task);
    if (run.error === 'superseded' || rozService.reviewConflict(run, current)) {
      rozDb.markRunInterrupted(run.id);
      if (run.error !== 'superseded') rozService.continueReview(owner, run.task);
      return;
    }
    // Leave the old submission attached for normal fail-closed settlement at the limit.
    const count = input.restartRecoveryCount ?? 0;
    if (!Number.isInteger(count) || count < 0 || count >= 2) return;
    const snapshot = input.task.worktree;
    if (current.worktree || snapshot) {
      if (current.worktree?.state !== 'ready' || snapshot?.state !== 'ready' ||
          current.worktree.generation !== snapshot.generation) return;
    }
    input.restartRecoveryCount = count + 1;
    if (!hasNativeHistory) {
      // A native id with no history may be unusable. Return the same active run to
      // worker submit(), which rechecks worktree ownership and stale reviews.
      delete input.restartInstruction;
      rozDb.updateRunForRestart(run.id, null, randomBytes(32).toString('hex'), serializeRozRunInput(input));
      rozService.replaceRozSession(run);
      wakeRozWorker();
      return;
    }
    instruction = '上一轮只读评审因 CloudCLI 服务重启中断。请根据已有进度继续评审，避免重复已完成的检查，只提交一次裁决。';
  } else if (rozDb.hasRunInState({ owner, task: run.task, threadId:run.task ? undefined : threadId, state: 'queued' }) ||
      (!run.task && sessionControlDb.hasReadyFollowup(session))) {
    // User instructions already waiting on this task take over on the next worker tick.
    rozDb.markRunInterrupted(run.id);
    return;
  }

  if (run.provider === 'codex' && rozDb.getRozSessionRuntimeAndLegacy(run.rozSessionId)?.legacyTools) {
    // thread/resume cannot update dynamicTools. Re-enter worker submission with
    // the same logical run, review budget and original report receipt namespace.
    if (isTaskRunInput(input)) input.reportBinding ??= run.rozSessionId;
    input.restartInstruction = instruction;
    rozDb.updateRunForRestart(run.id, null, randomBytes(32).toString('hex'), serializeRozRunInput(input));
    rozService.replaceRozSession(run);
    wakeRozWorker();
    return;
  }

  // Keep the same logical run (including its MCP command receipts) and resume the native history.
  const next = sessionControlService.enqueue(owner, session, instruction, {
    model: run.model,
    effort: run.effort,
    permissionMode: run.permissionMode,
    allowRoz: true,
    ...(run.task ? { unattended: true } : {}),
  });
  // Interactive main sessions supply input as native context, so include the instruction there too.
  if (!isTaskRunInput(input)) delete input.workingMemory;
  input.restartInstruction = instruction;
  rozDb.updateRunForRestart(run.id, next.submissionId, randomBytes(32).toString('hex'), serializeRozRunInput(input));
  wakeRozWorker();
}

type DeliveryReceipt = { rozDeliveryReplyId: number; receipt: string };

class ExpiredReply extends Error {}

async function prepareRozChat(sessionId: string, owner: number, content: string, reply?: unknown, delivery?: DeliveryReceipt) {
  const submitted = dispatchIdentity.getStore();
  const existing = submitted ? sessionControlDb.get(submitted, owner) : null;
  if (submitted && (existing?.sessionId !== sessionId || existing.state !== 'running')) {
    throw new Error(rozStrings(owner).badSubmission);
  }
  if (existing && submitted) {
    const snapshot = rozDb.getActiveRunExecutionSnapshot(sessionId, submitted, owner);
    if (snapshot) {
      rozDb.checkDispatch(owner,sessionId,submitted);
      return { snapshot };
    }
  }
  const rozSession = rozDb.findMainRozSessionByRuntimeId(sessionId, owner);
  if (!rozSession) throw new Error(rozStrings(owner).denied);
  const selection = await defaultExecution(owner);
  const {threadId} = rozSession;
  const latest = rozDb.findLatestRozSession(owner, '','executor',threadId);
  const expectedCwd = rozDb.getWorkspacePath(owner);
  if (
    rozDb.isWorkspaceMoving(owner) ||
    !latest?.isCurrent || !rozSession.current ||
    latest.id !== rozSession.id ||
    latest.legacyTools ||
    latest.cwd !== expectedCwd ||
    selection.provider !== rozSession.provider ||
    selection.model !== rozSession.model
  )
    throw new Error(rozStrings(owner).defaultsChanged.replace('{{name}}', () => rozService.displayName(owner)));
  const { model, provider, effort } = selection;
  const now = new Date().toISOString();
  const row: SessionSubmission = existing ?? {
    submissionId: randomUUID(),
    sessionId,
    userId: owner,
    content,
    options: { model, effort, permissionMode: selection.permissionMode },
    state: 'running',
    result: [],
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  const runId = randomUUID();
  const eventId = runCommittedTransaction(() => {
    if (delivery) {
      const binding = rozDb.findLatestRozSession(owner, '', 'executor', threadId);
      if (reply !== undefined || binding?.id !== rozSession.id || !binding.isCurrent || binding.legacyTools ||
          !matchesDeliveryReply(owner, threadId, delivery.rozDeliveryReplyId, content)) {
        throw new ExpiredReply(rozStrings(owner).denied);
      }
    }
    if (threadId) {
      const binding = rozDb.findMainRozSessionByRuntimeId(sessionId,owner);
      if (!binding?.current || binding.id!==rozSession.id || sessionsDb.getSessionById(sessionId)?.isArchived!==0)
        throw new RozError('denied',409);
      rozDb.checkSideSlot(owner,threadId,false);
      rozThreads.firstMessage(owner,threadId,content);
    }
    if (!existing) sessionControlDb.insert(row);
    const session = sessionsDb.getSessionById(sessionId);
    const history = session?.provider_session_id
      ? undefined
      : rozDb.listMessages(owner, '', Number.MAX_SAFE_INTEGER, 200,threadId).slice(-16);
    const revision = rozDb.insertMessage(owner, '', 'user', content,'',null,threadId);
    const { instructions, profile, memory, memoryTopics, name } = rozService.settings(owner);
    const input = serializeRozRunInput({
      interactive: true,
      ...(delivery && { deliveryReply: true }),
      rozName: rozService.displayName(owner, name),
      instructions,
      profile,
      memory,
      ...(memoryTopics?.length && { memoryTopics }),
      history,
      ...mainTaskContext(owner, content, rozSession.id),
      quotedMessage: quotedMessage(owner, sessionId, threadId, reply),
      request: content,
    });
    rozDb.insertActiveMainRun({
      id: runId,
      owner,
      revision,
      model,
      input,
      rozSessionId: rozSession.id,
      session: sessionId,
      submission: row.submissionId,
      capability: randomBytes(32).toString('hex'),
      provider,
      effort,
      permissionMode: selection.permissionMode,
    });
    return revision;
  }, Boolean(delivery));
  return { eventId, existing, row, selection, runId };
}

/** Runtime interceptor: only failures before commit reject a shortcut, never a later model error. */
export async function runRozChat(
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (writer: ProviderRuntimeWriter, execution: RozExecution) => Promise<unknown>,
  reply?: unknown,
  raw?: { rozDeliveryReplyId: unknown; receipt: unknown },
) {
  let delivery: DeliveryReceipt | undefined;
  if (raw) {
    const { rozDeliveryReplyId, receipt } = raw;
    if (typeof rozDeliveryReplyId !== 'number' || !Number.isSafeInteger(rozDeliveryReplyId) || rozDeliveryReplyId <= 0 ||
        typeof receipt !== 'string' || !/^[a-f0-9]{32}$/.test(receipt)) throw new RozError('denied');
    delivery = { rozDeliveryReplyId, receipt };
  }
  const prepared = await prepareRozChat(sessionId, owner, content, reply, delivery).catch(error => {
    if (delivery) {
      try {
        broadcastToConnectedClients(JSON.stringify({
          kind: 'roz_delivery_reply_rejected', sessionId, ...delivery,
          reason: error instanceof ExpiredReply ? 'expired' : 'failed',
        }), owner);
      } catch {
        console.warn('Roz rejection notification unavailable');
      }
    }
    throw error;
  });
  if (prepared.snapshot) return run(writer, prepared.snapshot);
  const { eventId, existing, row, selection, runId } = prepared;
  // Every accepted user turn retires the previous question. Never broadcast reply text.
  try {
    broadcastToConnectedClients(JSON.stringify({ kind: 'roz_message_reply_accepted', sessionId, eventId, quoted: reply !== undefined || !!delivery, ...delivery }), owner);
  } catch {
    console.warn('Roz reply notification unavailable');
  }
  // The outer dispatcher already tracks queued and scheduled turns.
  if (existing) return run(writer, selection);
  const live = chatRunRegistry.getRun(sessionId);
  const tracker = createSubmissionResult(row, () => Boolean(live?.userCancelling), {
    isRestartAborting: () => chatRunRegistry.isRestartAborting(live),
  });
  let observedUsage: RozRunUsage | undefined;
  let runError: string | null = null;
  try {
    await dispatchIdentity.run(row.submissionId, () =>
      run(
        {
          ...writer,
          userId: writer.userId,
          setSessionId: writer.setSessionId?.bind(writer),
          send(event) {
            writer.send(event);
            tracker.observe(event);
            const msg = event as { kind?: unknown; text?: unknown; tokenBudget?: unknown } | null;
            if (msg?.kind === 'status' && msg.text === 'token_budget' && msg.tokenBudget) {
              const extracted = extractRunUsage(msg.tokenBudget);
              if (extracted.tokensUsed != null || extracted.costUsd != null) {
                observedUsage = {
                  tokensUsed: extracted.tokensUsed ?? observedUsage?.tokensUsed ?? null,
                  costUsd: extracted.costUsd ?? observedUsage?.costUsd ?? null,
                };
              }
            }
          },
        },
        selection,
      ),
    );
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    if (observedUsage) {
      rozDb.recordRunUsage(runId, observedUsage.tokensUsed, observedUsage.costUsd);
    }
    const completeEvent = chatRunRegistry.findCompleteEvent(live);
    if (live?.userCancelling && !completeEvent) {
      tracker.cancel();
    } else {
      tracker.finish(
        { started: true, error: runError },
        completeEvent,
      );
    }
    // Make the final assistant timeline anchor available without waiting for
    // the worker's idle sweep. Settlement still checks the submission state.
    wakeRozWorker();
  }
}

// Automatically wire Roz's runtime interceptor and active-context hooks when loaded.
ensureRozRuntimeDefaults(runRozChat);
