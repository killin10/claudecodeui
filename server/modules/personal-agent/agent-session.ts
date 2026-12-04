import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { dispatchIdentity, getConnection, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { providerModelsService, openCodeHistoryExists } from '@/modules/providers/index.js';
import { createSubmissionResult, sessionControlService } from '@/modules/session-control/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeWriter, SessionSubmission } from '@/shared/types.js';

import type { AgentExecution } from '../../../shared/personal-agent.js';

import { agentService } from './agent.service.js';
import { agentResources } from './agent-resources.js';

/** Worker and interactive entry share an idempotent allocation per assistant binding. */
export async function ensureBindingSession(owner: number, id: string) {
  const db = getConnection();
  const binding = db
    .prepare('SELECT directory,provider,model,effort,session,task FROM agent_bindings WHERE owner=? AND id=?')
    .get(owner, id) as AgentExecution & { directory: string; session: string; task: string };
  if (binding.session) return binding.session;
  await mkdir(binding.directory, { recursive: true, mode: 0o700 });
  const created = await sessionControlService.create(owner, {
    provider: binding.provider,
    effort: binding.effort || undefined,
    model: binding.model || undefined,
    projectPath: binding.directory,
    title: binding.task ? 'Assistant task' : '我的助理',
    permissionMode: 'default',
    clientToken: 'assistant.' + id,
  });
  db.prepare('UPDATE agent_bindings SET session=? WHERE id=?').run(created.sessionId, id);
  return created.sessionId;
}

/** Resolve an owner's default model through the selected executor's own catalog. */
export async function defaultExecution(owner: number): Promise<AgentExecution> {
  const { provider, model, effort } = agentService.settings(owner);
  return {
    provider,
    effort,
    model: model || (await providerModelsService.getProviderModels(provider)).DEFAULT,
  };
}

/** Opens the current executor binding, including sessions created by earlier releases. */
export async function openAssistantSession(owner: number) {
  const selection = await defaultExecution(owner);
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
  return { sessionId, execution: selection };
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
    throw new Error('Invalid assistant submission.');
  }
  if (existing) {
    const snapshot = db
      .prepare(
        "SELECT provider,model,effort FROM agent_runs WHERE session=? AND submission=? AND owner=? AND state='active'",
      )
      .get(sessionId, submitted, owner) as AgentExecution | undefined;
    if (snapshot) return run(writer, snapshot);
  }
  const binding = db
    .prepare("SELECT id,provider,model FROM agent_bindings WHERE session=? AND owner=? AND task=''")
    .get(sessionId, owner) as (AgentExecution & { id: string }) | undefined;
  if (!binding) throw new Error('This assistant session cannot be used by this account.');
  const selection = await defaultExecution(owner);
  if (selection.provider !== binding.provider || selection.model !== binding.model)
    throw new Error('助理的默认执行器或模型已变更，请重新打开「我的助理」后发送。');
  const { model, provider, effort } = selection;
  const now = new Date().toISOString();
  const row: SessionSubmission = existing ?? {
    submissionId: randomUUID(),
    sessionId,
    userId: owner,
    content,
    options: { model, effort },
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
      authorizedSources: sources,
      request: content,
      resources,
    });
    db.prepare(
      `INSERT INTO agent_runs(id,owner,task,revision,model,input,binding,state,session,submission,capability,provider,effort)
      VALUES (?,?,'',?,?,?,?,'active',?,?,?,?,?)`,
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
