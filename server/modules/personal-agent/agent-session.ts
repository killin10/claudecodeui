import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { personalAgentDb, projectsDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { isProviderNativeHistoryAvailable, providerModelsService } from '@/modules/providers/index.js';
import { createSubmissionResult, sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients, chatRunRegistry } from '@/modules/websocket/index.js';
import { dispatchIdentity, isOwnerScopedProvider } from '@/shared/index.js';
import type { AgentExecution, ProviderRuntimeWriter, SessionSubmission } from '@/shared/index.js';

import { assistantStrings } from './agent-i18n.js';
import { taskContext, referencedEvent } from './agent-events.js';
import { extractRunUsage, type AgentRunUsage } from './agent-run-usage.js';
import { wakeAgentWorker } from './agent-wake.js';
import { agentService, runCommittedTransaction, serializeAgentRunInput } from './agent.service.js';
import { ensurePersonalAgentRuntimeDefaults } from './assistant-runtime-interceptor.js';

function initialSessionTitle(owner: number, agentSessionId: string): string | undefined {
  const receipt = sessionControlDb.receipt(owner, 'create', 'assistant.' + agentSessionId);
  return receipt ? JSON.parse(receipt.response).title : undefined;
}

/** Used by Notifications for main conversations only; task and manually edited titles remain session-owned. */
export function assistantNotificationTitle(owner: number, sessionId: string, provider: string) {
  const binding = personalAgentDb.findMainAgentSessionByRuntimeId(sessionId, owner);
  if (!binding || binding.provider !== provider) return null;
  const stored = sessionsDb.getSessionName(sessionId, provider);
  if (stored && stored !== initialSessionTitle(owner, binding.id)) return stored;
  return agentService.displayName(owner);
}

/** Worker and interactive entry share an idempotent allocation per assistant session generation. */
export async function ensureRuntimeSession(owner: number, id: string) {
  const agentSession = personalAgentDb.getAgentSessionForEnsure(owner, id);
  if (!agentSession) throw new Error(assistantStrings(owner).denied);
  if (agentSession.session) return agentSession.session;
  await mkdir(agentSession.directory, { recursive: true, mode: 0o700 });
  // Owner-scoped providers accept only registered projects. This path came from the binding.
  if (isOwnerScopedProvider(agentSession.provider) && !projectsDb.getProjectPath(agentSession.directory)) {
    projectsDb.createProjectPath(agentSession.directory);
  }
  const token = 'assistant.' + id;
  // A retry must use the original creation title even if the owner has since changed language or assistant name.
  const previousTitle = initialSessionTitle(owner, id);
  const title = previousTitle ?? (agentSession.task
    ? agentService.task(owner, agentSession.task).title
    : agentService.displayName(owner));
  // Persist ownership before the session service can publish a sidebar event in a shared project.
  const attach = (sessionId: string) => personalAgentDb.attachRuntimeSession(id, sessionId);
  const created = await sessionControlService.create(owner, {
    provider: agentSession.provider,
    effort: agentSession.effort || undefined,
    model: agentSession.model || undefined,
    projectPath: agentSession.directory,
    title,
    permissionMode: agentSession.permissionMode,
    clientToken: token,
  }, attach);
  if (previousTitle !== undefined) attach(created.sessionId);
  if (!agentSession.task) {
    broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_session_bound' }), owner);
  }
  return created.sessionId;
}

/** Resolve an owner's default model through the selected executor's own catalog. */
async function defaultExecution(owner: number): Promise<AgentExecution> {
  const { provider, model, effort, permissionMode } = agentService.settings(owner);
  const workspacePath = personalAgentDb.getWorkspacePath(owner)?.trim() || undefined;
  return {
    provider,
    permissionMode,
    effort,
    model: model || (await providerModelsService.getProviderModels(provider, workspacePath)).DEFAULT,
  };
}

const opening = new Map<number,number>();

/** The migrator waits for session creation to finish attaching its runtime session before switching cwd. */
export function openingAssistantSession(owner: number) {
  return opening.has(owner);
}

/** Opens the current executor session generation, including sessions created by earlier releases. */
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
    const { session, agentSessionId, ...execution } = active;
    return { sessionId: session, initialTitle: initialSessionTitle(owner, agentSessionId), execution };
  }
  const id = runCommittedTransaction(() => {
    let key = agentService.ensureAgentSession(owner, '', selection);
    const existingSession = personalAgentDb.getAgentSessionRuntimeId(key);
    if (existingSession) {
      const session = sessionsDb.getSessionById(existingSession);
      if (
        !session ||
        session.isArchived ||
        !isProviderNativeHistoryAvailable(session.provider, session.provider_session_id)
      ) {
        key = agentService.ensureAgentSession(owner, '', selection, true);
      }
    }
    return key;
  });
  const sessionId = await ensureRuntimeSession(owner, id);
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
    ...(run.task ? { unattended: true } : {}),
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
  const agentSession = personalAgentDb.findMainAgentSessionByRuntimeId(sessionId, owner);
  if (!agentSession) throw new Error(assistantStrings(owner).denied);
  const selection = await defaultExecution(owner);
  const latest = personalAgentDb.findLatestAgentSession(owner, '');
  const expectedCwd = personalAgentDb.getWorkspacePath(owner);
  if (
    personalAgentDb.isWorkspaceMoving(owner) ||
    !latest ||
    latest.id !== agentSession.id ||
    latest.legacyTools ||
    latest.cwd !== expectedCwd ||
    selection.provider !== agentSession.provider ||
    selection.model !== agentSession.model
  )
    throw new Error(assistantStrings(owner).defaultsChanged.replace('{{name}}', () => agentService.displayName(owner)));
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
    const { instructions, profile, memory, name } = agentService.settings(owner);
    const input = serializeAgentRunInput({
      interactive: true,
      assistantName: agentService.displayName(owner, name),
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
      agentSessionId: agentSession.id,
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
  const tracker = createSubmissionResult(row, () => Boolean(live?.userCancelling));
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
      personalAgentDb.recordRunUsage(runId, observedUsage.tokensUsed, observedUsage.costUsd);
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
  }
}

// Automatically wire Personal Agent's runtime interceptor and active-context hooks when loaded.
ensurePersonalAgentRuntimeDefaults(runAssistantChat);
