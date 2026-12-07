import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { assistantStrings, dispatchIdentity, getConnection, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { providerModelsService, openCodeHistoryExists } from '@/modules/providers/index.js';
import { createSubmissionResult, sessionControlService } from '@/modules/session-control/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeWriter, SessionSubmission } from '@/shared/types.js';

import type { AgentExecution, AgentRun } from '../../../shared/personal-agent.js';

import { taskContext, referencedEvent } from './agent-events.js';
import { agentService } from './agent.service.js';
import { agentResources } from './agent-resources.js';

function initialSessionTitle(owner: number, bindingId: string): string | undefined {
  const receipt = sessionControlDb.receipt(owner, 'create', 'assistant.' + bindingId);
  return receipt ? JSON.parse(receipt.response).title : undefined;
}

/** Worker and interactive entry share an idempotent allocation per assistant binding. */
export async function ensureBindingSession(owner: number, id: string) {
  const db = getConnection();
  const binding = db
    .prepare('SELECT coalesce(nullif(cwd,\'\'),directory) AS directory,provider,model,effort,permissionMode,session,task FROM agent_bindings WHERE owner=? AND id=?')
    .get(owner, id) as AgentExecution & { directory: string; session: string; task: string };
  if (binding.session) return binding.session;
  await mkdir(binding.directory, { recursive: true, mode: 0o700 });
  const token = 'assistant.' + id;
  // A retry must use the original creation title even if the owner has since changed languages.
  const previousTitle = initialSessionTitle(owner, id);
  const title = previousTitle ?? assistantStrings(owner)[binding.task ? 'taskSession' : 'title'];
  // Persist ownership before the session service can publish a sidebar event in a shared project.
  const bind = (sessionId:string) => db.prepare('UPDATE agent_bindings SET session=? WHERE id=?').run(sessionId,id);
  const created = await sessionControlService.create(owner, {
    provider: binding.provider,
    effort: binding.effort || undefined,
    model: binding.model || undefined,
    projectPath: binding.directory,
    title,
    permissionMode: sessionControlService.permissionOption(binding.permissionMode),
    clientToken: token,
  }, bind);
  if (previousTitle !== undefined) bind(created.sessionId);
  return created.sessionId;
}

/** Resolve an owner's default model through the selected executor's own catalog. */
export async function defaultExecution(owner: number): Promise<AgentExecution> {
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
  if (agentService.moving(owner)) {
    const active = getConnection().prepare(`SELECT session,binding,provider,model,effort,permissionMode
      FROM agent_runs WHERE owner=? AND task='' AND state='active' AND session<>'' ORDER BY rowid DESC LIMIT 1`)
      .get(owner) as (AgentExecution & {session:string; binding:string}) | undefined;
    if (!active) throw new Error(assistantStrings(owner).workspaceBusy);
    const { session, binding, ...execution } = active;
    return { sessionId: session, initialTitle: initialSessionTitle(owner,binding), execution };
  }
  const id = getConnection().transaction(() => {
    let key = agentService.binding(owner, '', selection);
    const row = getConnection().prepare('SELECT session FROM agent_bindings WHERE id=?').get(key) as {
      session: string;
    };
    if (row.session) {
      const session = sessionsDb.getSessionById(row.session);
      if (
        !session ||
        session.isArchived ||
        (session.provider === 'opencode' &&
          session.provider_session_id &&
          !openCodeHistoryExists(session.provider_session_id))
      ) {
        key = agentService.binding(owner, '', selection, true);
      }
    }
    return key;
  })();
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
  const db = getConnection();
  const run = db.prepare(`
    SELECT r.* FROM agent_runs r
    JOIN agent_bindings b ON b.id=r.binding AND b.session=r.session AND b.owner=r.owner AND b.task=r.task
    JOIN session_submissions s ON s.id=r.submission AND s.session_id=r.session AND s.user_id=r.owner
    JOIN users u ON u.id=r.owner
    LEFT JOIN agent_tasks t ON t.id=r.task AND t.owner=r.owner
    WHERE r.session=? AND r.state='active' AND r.reported=0
      AND s.state IN ('running','interrupted','failed','cancelled')
      AND (r.task='' OR (t.status IN ('running','queued') AND t.deletion=0))
      AND r.rowid=(SELECT max(rowid) FROM agent_runs WHERE session=r.session AND submission<>'')
  `).get(session) as AgentRun | undefined;
  if (!run) return;

  const { owner } = run;
  // User instructions already waiting on this task take over on the worker's next tick.
  const queued = db.prepare("SELECT 1 FROM agent_runs WHERE owner=? AND task=? AND state='queued'").get(owner, run.task);
  if (queued || (!run.task && sessionControlDb.hasReadyFollowup(session))) {
    db.prepare("UPDATE agent_runs SET state='interrupted', capability='' WHERE id=?").run(run.id);
    return;
  }

  // Keep the same logical run (including its MCP command receipts) and resume the native history.
  const next = sessionControlService.enqueue(owner, session, instruction, {
    model: run.model,
    effort: run.effort,
    permissionMode: sessionControlService.permissionOption(run.permissionMode),
  });
  // Interactive main sessions supply input as native context, so include the instruction there too.
  db.prepare("UPDATE agent_runs SET submission=?, capability=?, input=json_set(input,'$.restartInstruction',?) WHERE id=?")
    .run(next.submissionId, randomBytes(32).toString('hex'), instruction, run.id);
}

/** Records a native chat turn under the owning assistant and scopes MCP access to its running submission. */
export async function runAssistantChat(
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (writer: ProviderRuntimeWriter, execution: AgentExecution) => Promise<unknown>,
) {
  const db = getConnection();
  const submitted = dispatchIdentity.getStore();
  const existing = submitted ? sessionControlDb.get(submitted, owner) : null;
  if (submitted && (existing?.sessionId !== sessionId || existing.state !== 'running')) {
    throw new Error(assistantStrings(owner).badSubmission);
  }
  if (existing) {
    const snapshot = db
      .prepare(
        "SELECT provider,model,effort,permissionMode FROM agent_runs WHERE session=? AND submission=? AND owner=? AND state='active'",
      )
      .get(sessionId, submitted, owner) as AgentExecution | undefined;
    if (snapshot) return run(writer, snapshot);
  }
  const binding = db
    .prepare("SELECT id,provider,model FROM agent_bindings WHERE session=? AND owner=? AND task=''")
    .get(sessionId, owner) as (AgentExecution & { id: string }) | undefined;
  if (!binding) throw new Error(assistantStrings(owner).denied);
  const selection = await defaultExecution(owner);
  if (agentService.moving(owner) || agentService.binding(owner, '', selection) !== binding.id)
    throw new Error(assistantStrings(owner).defaultsChanged);
  if (selection.provider !== binding.provider || selection.model !== binding.model)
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
  db.transaction(() => {
    if (!existing) sessionControlDb.insert(row);
    const session = sessionsDb.getSessionById(sessionId);
    const history = session?.provider_session_id ? undefined : agentService.messages(owner).slice(-16);
    const revision = agentService.addMessage(owner, '', 'user', content);
    const { instructions, profile, memory } = agentService.settings(owner);
    const sources = agentResources.list(owner) as { id: string; name: string }[];
    const selected = sources.filter((source) => content.includes(source.name)).map((source) => source.id);
    const resources = agentResources.snapshot(owner, '', selected);
    const input = JSON.stringify({
      instructions,
      profile,
      memory,
      history,
      taskUpdates: taskContext(owner),
      quotedEvent: referencedEvent(owner, content),
      authorizedSources: sources,
      request: content,
      resources,
    });
    db.prepare(
      `INSERT INTO agent_runs(id,owner,task,revision,model,input,binding,state,session,submission,capability,provider,effort,permissionMode)
      VALUES (?,?,'',?,?,?,?,'active',?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      owner,
      revision,
      model,
      input,
      binding.id,
      sessionId,
      row.submissionId,
      randomBytes(32).toString('hex'),
      provider,
      effort,
      selection.permissionMode,
    );
  })();
  // The outer dispatcher already tracks queued and scheduled turns.
  if (existing) return run(writer, selection);
  const live = chatRunRegistry.getRun(sessionId);
  const tracker = createSubmissionResult(row, () => false);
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
          },
        },
        selection,
      ),
    );
  } finally {
    tracker.finish(
      { started: true, error: null },
      live?.events.find((event) => event.kind === 'complete'),
    );
  }
}
