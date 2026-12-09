import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { personalAgentDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { isProviderNativeHistoryAvailable, providerModelsService } from '@/modules/providers/index.js';
import { createSubmissionResult, sessionControlService } from '@/modules/session-control/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { dispatchIdentity } from '@/shared/index.js';
import type { AgentExecution, ProviderRuntimeWriter, SessionSubmission } from '@/shared/index.js';

import { assistantStrings } from './agent-i18n.js';
import { taskContext, referencedEvent } from './agent-events.js';
import { extractRunUsage, type AgentRunUsage } from './agent-results.js';
import { wakeAgentWorker } from './agent-wake.js';
import { agentService, runCommittedTransaction, serializeAgentRunInput } from './agent.service.js';

function initialSessionTitle(owner: number, bindingId: string): string | undefined {
  const receipt = sessionControlDb.receipt(owner, 'create', 'assistant.' + bindingId);
  return receipt ? JSON.parse(receipt.response).title : undefined;
}

/** Worker and interactive entry share an idempotent allocation per assistant binding. */
export async function ensureBindingSession(owner: number, id: string) {
  const binding = personalAgentDb.getBindingForSessionEnsure(owner, id);
  if (!binding) throw new Error(assistantStrings(owner).denied);
  if (binding.session) return binding.session;
  await mkdir(binding.directory, { recursive: true, mode: 0o700 });
  const token = 'assistant.' + id;
  // A retry must use the original creation title even if the owner has since changed languages.
  const previousTitle = initialSessionTitle(owner, id);
  const title = previousTitle ?? assistantStrings(owner)[binding.task ? 'taskSession' : 'title'];
  // Persist ownership before the session service can publish a sidebar event in a shared project.
  const bind = (sessionId: string) => personalAgentDb.setBindingSession(id, sessionId);
  const created = await sessionControlService.create(owner, {
    provider: binding.provider,
    effort: binding.effort || undefined,
    model: binding.model || undefined,
    projectPath: binding.directory,
    title,
    permissionMode: binding.permissionMode,
    clientToken: token,
  }, bind);
  if (previousTitle !== undefined) bind(created.sessionId);
  return created.sessionId;
}

/** Resolve an owner's default model through the selected executor's own catalog. */
async function defaultExecution(owner: number): Promise<AgentExecution> {
  const { provider, model, effort, permissionMode } = agentService.settings(owner);
  return {
    provider,
    permissionMode,
    effort,
    model: model || (await providerModelsService.getProviderModels(provider)).DEFAULT,
  };
}

const opening = new Map<number,number>();

/** The migrator waits for session creation to finish publishing its binding before switching cwd. */
export function openingAssistantSession(owner: number) {
  return opening.has(owner);
}

/** Opens the current executor binding, including sessions created by earlier releases. */
export async function openAssistantSession(owner:number) {
  opening.set(owner,(opening.get(owner) ?? 0) + 1);
  try { return await openSession(owner); }
  finally {
    const remaining = opening.get(owner)! - 1;
    if (remaining) opening.set(owner,remaining);
    else opening.delete(owner);
  }
}

async function openSession(owner: number) {
  const selection = await defaultExecution(owner);
  if (personalAgentDb.isWorkspaceMoving(owner)) {
    const active = personalAgentDb.getLatestActiveMainRun(owner);
    if (!active) throw new Error(assistantStrings(owner).workspaceBusy);
    const { session, binding, ...execution } = active;
    return { sessionId: session, initialTitle: initialSessionTitle(owner,binding), execution };
  }
  const id = runCommittedTransaction(() => {
    let key = agentService.binding(owner, '', selection);
    const existingSession = personalAgentDb.getBindingSession(key);
    if (existingSession) {
      const session = sessionsDb.getSessionById(existingSession);
      if (
        !session ||
        session.isArchived ||
        !isProviderNativeHistoryAvailable(session.provider, session.provider_session_id)
      ) {
        key = agentService.binding(owner, '', selection, true);
      }
    }
    return key;
  });
  const sessionId = await ensureBindingSession(owner, id);
  const row = sessionsDb.getSessionById(sessionId);
  if (row && (row.effort || '') !== selection.effort)
    sessionsDb.setSessionEffort(sessionId, selection.effort);
  if (row && row.permission_mode !== selection.permissionMode)
    sessionsDb.setSessionPermissionMode(sessionId, selection.permissionMode);
  // Preserve user renames while allowing the workspace to translate the generated session title live.
  return { sessionId, execution: selection, initialTitle: initialSessionTitle(owner, id) };
}

/** Session restart recovery calls this inside the transaction that consumes the native session marker. */
export function resumeAssistantRun(session: string, instruction: string) {
  const run = personalAgentDb.findResumableRun(session);
  if (!run) return;

  const { owner } = run;
  // User instructions already waiting on this task take over on the worker's next tick.
  const queued = personalAgentDb.hasRunInState({ owner, task: run.task, state: 'queued' });
  if (queued || (!run.task && sessionControlDb.hasReadyFollowup(session))) {
    personalAgentDb.markRunInterrupted(run.id);
    return;
  }

  // Keep the same logical run (including its MCP command receipts) and resume the native history.
  const next = sessionControlService.enqueue(owner, session, instruction, {
    model: run.model,
    effort: run.effort,
    permissionMode: run.permissionMode,
    allowAssistant: true,
  });
  // Interactive main sessions supply input as native context, so include the instruction there too.
  personalAgentDb.updateRunForRestart(run.id, next.submissionId, randomBytes(32).toString('hex'), instruction);
  wakeAgentWorker();
}

/** Records a native chat turn under the owning assistant and scopes MCP access to its running submission. */
export async function runAssistantChat(
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (writer: ProviderRuntimeWriter, execution: AgentExecution) => Promise<unknown>,
) {
  const submitted = dispatchIdentity.getStore();
  const existing = submitted ? sessionControlDb.get(submitted, owner) : null;
  if (submitted && (existing?.sessionId !== sessionId || existing.state !== 'running')) {
    throw new Error(assistantStrings(owner).badSubmission);
  }
  if (existing && submitted) {
    const snapshot = personalAgentDb.getActiveRunExecutionSnapshot(sessionId, submitted, owner);
    if (snapshot) return run(writer, snapshot);
  }
  const binding = personalAgentDb.findMainBindingBySession(sessionId, owner);
  if (!binding) throw new Error(assistantStrings(owner).denied);
  const selection = await defaultExecution(owner);
  const latest = personalAgentDb.findLatestBinding(owner, '');
  const expectedCwd = personalAgentDb.getWorkspacePath(owner);
  if (
    personalAgentDb.isWorkspaceMoving(owner) ||
    !latest ||
    latest.id !== binding.id ||
    latest.legacyTools ||
    latest.cwd !== expectedCwd ||
    selection.provider !== binding.provider ||
    selection.model !== binding.model
  )
    throw new Error(assistantStrings(owner).defaultsChanged);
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
  runCommittedTransaction(() => {
    if (!existing) sessionControlDb.insert(row);
    const session = sessionsDb.getSessionById(sessionId);
    const history = session?.provider_session_id
      ? undefined
      : personalAgentDb.listMessages(owner, '', Number.MAX_SAFE_INTEGER, 200).slice(-16);
    const revision = personalAgentDb.insertMessage(owner, '', 'user', content);
    const { instructions, profile, memory } = agentService.settings(owner);
    const input = serializeAgentRunInput({
      interactive: true,
      instructions,
      profile,
      memory,
      history,
      taskUpdates: taskContext(owner),
      quotedEvent: referencedEvent(owner, content),
      request: content,
    });
    personalAgentDb.insertActiveMainRun({
      id: runId,
      owner,
      revision,
      model,
      input,
      binding: binding.id,
      session: sessionId,
      submission: row.submissionId,
      capability: randomBytes(32).toString('hex'),
      provider,
      effort,
      permissionMode: selection.permissionMode,
    });
  });
  // The outer dispatcher already tracks queued and scheduled turns.
  if (existing) return run(writer, selection);
  const live = chatRunRegistry.getRun(sessionId);
  const tracker = createSubmissionResult(row, () => false);
  let observedUsage: AgentRunUsage | undefined;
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
                observedUsage = extracted;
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
      personalAgentDb.recordRunUsage(runId, observedUsage.tokensUsed, observedUsage.costUsd);
    }
    tracker.finish(
      { started: true, error: runError },
      chatRunRegistry.findCompleteEvent(live),
    );
  }
}
