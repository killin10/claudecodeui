import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import { createNormalizedMessage, dispatchIdentity } from '@/shared/index.js';

import { AssistantError, assistantStrings } from '../agent-i18n.js';
import type { AgentExecution, AgentRun } from '../../../../shared/personal-agent.js';

const execution = (model: string) => ({ provider: 'opencode' as const, model, effort: '', permissionMode: 'default' });
const AGENT_RUN_COLS =
  "id, owner, coalesce(task_id,'') AS task, revision, model, input, agent_session_id AS agentSessionId, state, coalesce(session_id,'') AS session, coalesce(submission_id,'') AS submission, error, provider, permission_mode AS permissionMode, effort";
const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-agent-db-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
// Provider imports can initialize auth at module load. Bind the fixture before loading them.
const { agentService, command, pruneOldCommands } = await import('../agent.service.js');
const { reportResult, settle } = await import('../agent-results.js');
const { resumeAssistantRun } = await import('../agent-session.js');
before(async () => {
  assert.equal(getConnection().name, process.env.DATABASE_PATH);
  await initializeDatabase();
  await initializeDatabase();
  getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('test','unused')").run();
});
after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});

test('presence reads the current main generation and only incoming owner timeline entries', async (t) => {
  const { mainPresence } = await import('../agent-events.js');
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  db.exec('SAVEPOINT presence_fixture');
  t.after(() => db.exec('ROLLBACK TO presence_fixture; RELEASE presence_fixture'));
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('presence','unused')").run().lastInsertRowid);
  assert.deepEqual(mainPresence(owner), { sessionId: null, latestId: 0 });
  const task = agentService.create(owner, execution('fixture'), {
    title: 'Fixture', requirement: 'Check', criteria: 'Done', requiresApproval: false,
  });
  personalAgentDb.insertMessage(owner, '', 'user', 'my request');
  personalAgentDb.insertMessage(owner, task.id, 'assistant', 'private task session');
  assert.deepEqual(mainPresence(owner), { sessionId: null, latestId: 0 });
  for (const model of ['first', 'second']) {
    const session = 'presence-' + model;
    const binding = agentService.ensureAgentSession(owner, '', execution(model));
    sessionsDb.createAppSession(session, 'opencode', root);
    personalAgentDb.attachRuntimeSession(binding, session);
    const latestId = personalAgentDb.insertMessage(owner, '', 'assistant', 'reply');
    assert.deepEqual(mainPresence(owner), { sessionId: session, latestId });
  }
  const run = agentService.detail(owner, task.id).runs[0];
  const latestId = personalAgentDb.insertTaskEventMessage({ ...run, owner, task: task.id } as AgentRun, 'delivery', 'Report', Date.now());
  personalAgentDb.insertMessage(1, '', 'assistant', 'other owner');
  assert.deepEqual(mainPresence(owner), { sessionId: 'presence-second', latestId });
});

test('archive pages include only earlier main turns, never the native session, another owner or task internals', async () => {
  const { archivedMainTurns } = await import('../agent-events.js');
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('archive','unused')").run().lastInsertRowid);
  const bind = (model: string, provider: 'opencode' | 'pi') => {
    const binding = agentService.ensureAgentSession(owner, '', { ...execution(model), provider });
    const session = 'archive-' + model;
    sessionsDb.createAppSession(session, provider, root);
    personalAgentDb.attachRuntimeSession(binding, session);
    return { binding, session };
  };
  const turn = (binding: string, body: string) => {
    const revision = personalAgentDb.insertMessage(owner, '', 'user', body);
    db.prepare("INSERT INTO agent_runs(id,owner,kind,revision,agent_session_id,model,input) VALUES(?,?,'main',?,?,'fixture','{}')")
      .run('archive-run-' + revision, owner, revision, binding);
    personalAgentDb.insertMessage(owner, '', 'assistant', 'reply-' + revision);
    return revision;
  };
  const old = bind('old', 'opencode');
  const first = turn(old.binding, '**synthetic feedback**');
  const second = turn(old.binding, '提交');
  const task = agentService.create(owner, execution('fixture'), { title: 'fixture', requirement: 'private task input', criteria: 'fixture result', requiresApproval: false });
  personalAgentDb.insertMessage(owner, task.id, 'assistant', 'private task reply');
  const taskBinding = personalAgentDb.findLatestAgentSession(owner, task.id)!;
  sessionsDb.createAppSession('archive-task-session', 'opencode', root);
  personalAgentDb.attachRuntimeSession(taskBinding.id, 'archive-task-session');
  personalAgentDb.insertMessage(1, '', 'user', 'foreign');
  const current = bind('new', 'pi');
  const newest = () => archivedMainTurns(owner, current.session, Number.MAX_SAFE_INTEGER, 2);
  assert.deepEqual(newest().turns.map(row => row.body), ['提交', 'reply-' + second]);
  turn(current.binding, '提交'); // identical text is not a deduplication key
  const page = newest();
  assert.deepEqual(page.turns.map(row => row.id), [second, second + 1]);
  const previous = archivedMainTurns(owner, current.session, page.before!, 2);
  assert.deepEqual(previous.turns.map(row => row.body), ['**synthetic feedback**', 'reply-' + first]);
  assert.equal(previous.before, null);
  // A result can settle after the new native session has already accepted a turn.
  personalAgentDb.insertMessage(owner, '', 'assistant', 'late old result', '', 'archive-run-' + second);
  assert.equal(newest().turns.at(-1)?.body, 'late old result');
  assert.throws(() => archivedMainTurns(1, current.session, 9999, 2), AssistantError);
  assert.throws(() => archivedMainTurns(owner, 'unknown', 9999, 2), AssistantError);
  assert.throws(() => archivedMainTurns(owner, 'archive-task-session', 9999, 2), AssistantError);
});

test('system messages use the owner’s current language and fall back for unknown preferences', (t) => {
  t.after(() => userPreferencesDb.savePreferences(1, { userLanguage: undefined }));
  userPreferencesDb.savePreferences(1, { userLanguage: 'zh-TW' });
  assert.equal(assistantStrings(1).title, '我的助理');
  const error = new AssistantError('invalidField', 400, { name: 'memory', max: 16000 });
  assert.match(error.messageFor(1), /記憶.*16000/);
  assert.match(error.messageFor(2), /Saved memories.*16000/);
  userPreferencesDb.savePreferences(1, { userLanguage: 'unknown' });
  assert.equal(assistantStrings(1).title, 'My Assistant');
});

test('pruneOldCommands retains only the newest command receipts per owner', () => {
  for (let i = 0; i < 5; i++) {
    command(1, `prune-test-${i}`, { i }, () => ({ ok: i }));
  }
  pruneOldCommands(2);
  const rows = getConnection()
    .prepare("SELECT token FROM idempotency_receipts WHERE user_id=1 AND scope='agent.command' AND token LIKE 'prune-test-%' ORDER BY rowid")
    .all() as { token: string }[];
  assert.deepEqual(rows.map(row => row.token), ['prune-test-3', 'prune-test-4']);
});

test('replay returns one task and only the owner can read or revise it', () => {
  const args = { title: 'Draft', requirement: 'Write', criteria: 'Deliver text', requiresApproval: true };
  const create = () => command(1, 'create', args, () => agentService.create(1, execution('model-a'), args));
  const first = create();
  assert.deepEqual(create(), first);
  assert.throws(
    () => command(1, 'create', { ...args, title: 'Conflict' }, () => null),
    /different arguments/,
  );
  assert.throws(() => agentService.detail(2, first.id), /not found/);
  const reply = { revision: first.revision, body: 'Keep it short' };
  command(1, 'reply', reply, () => agentService.reply(1, first.id, reply));
  assert.throws(
    () => command(1, 'other-device', reply, () => agentService.reply(1, first.id, reply)),
    /Task changed/,
  );
  assert.equal(agentService.detail(1, first.id).runs.length, 2);
  const bindings = getConnection()
    .prepare('SELECT DISTINCT agent_session_id FROM agent_runs WHERE task_id=?')
    .all(first.id);
  assert.equal(bindings.length, 1);
  const task = agentService.task(1, first.id);
  agentService.change(1, first.id, { action: 'model', model: 'model-b', revision: task.revision });
  agentService.reply(1, first.id, { revision: task.revision + 1, body: 'Next model' });
  assert.equal(
    getConnection().prepare('SELECT DISTINCT agent_session_id FROM agent_runs WHERE task_id=?').all(first.id).length,
    2,
  );
});
test('execution links use the last run with a session and isolate owner and event associations', async () => {
  const { taskEvents } = await import('../agent-events.js');
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const task = agentService.create(1, execution('model-a'), {
    title: 'Trace', requirement: 'Inspect', criteria: 'Done', requiresApproval: false,
  });
  const run = agentService.detail(1, task.id).runs[0];
  const session = 'synthetic-trace-session';
  sessionsDb.createAppSession(session, 'opencode', root);
  personalAgentDb.setRunSession(run.id, session);
  const eventId = personalAgentDb.insertTaskEventMessage({ ...run, owner: 1, task: task.id } as AgentRun, 'progress', 'Started', Date.now());
  agentService.reply(1, task.id, { revision: task.revision, body: 'Follow up' });
  assert.equal(agentService.task(1, task.id).latestSessionId, session);
  assert.equal(agentService.list(1).find(t => t.id === task.id)?.latestSessionId, session);
  assert.equal(taskEvents(1, eventId - 1)[0].sessionId, session);
  const context = agentService.taskSession(1, session);
  assert.equal(context.runNumber, 1);
  assert.equal(context.conversationEvent, eventId);
  assert.equal(context.taskTitle, task.title);
  const next = agentService.detail(1, task.id).runs[0];
  personalAgentDb.setRunSession(next.id, session);
  assert.equal(agentService.taskSession(1, session).runId, next.id);
  assert.equal(agentService.taskSession(1, session).runNumber, 2);
  assert.throws(() => agentService.taskSession(2, session), /not found/);
  assert.throws(() => agentService.taskSession(1, 'ordinary'), /not found/);
});

test('stopping a queued task cancels its turns and prohibits later replies', () => {
  const task = agentService.create(1, execution('a'), {
    title: 'Stop',
    requirement: 'Text',
    criteria: 'Done',
    requiresApproval: false,
  });
  agentService.change(1, task.id, { action: 'stop', revision: 1 });
  const result = agentService.detail(1, task.id);
  assert.equal(result.task.status, 'stopped');
  assert.equal(result.runs[0].state, 'cancelled');
  assert.throws(() => agentService.reply(1, task.id, { revision: 2, body: 'again' }), /closed/);
});

test('an in-flight supplement survives duplicate reconciliation and provider handoff', () => {
  const task = agentService.create(1, execution('A'), {
    title: 'Revisions',
    requirement: 'Deliver a label',
    criteria: 'Text',
    requiresApproval: true,
  });
  const active = getConnection()
    .prepare(`UPDATE agent_runs SET state='active', started_at=CURRENT_TIMESTAMP WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`)
    .get(task.id) as AgentRun;
  const changed = agentService.change(1, task.id, { action: 'model', revision: 1, model: 'B' });
  agentService.reply(1, task.id, { revision: changed.revision, body: 'Include the updated location' });
  assert.equal(agentService.detail(1, task.id).task.displayStatus, 'running');
  reportResult(active, 'draft-1', {
    outcome: 'completed',
    summary: 'Draft ready',
    artifacts: [{ title: 'Draft', body: 'Original draft' }],
  });
  settle(active, 'succeeded', '');
  settle(active, 'succeeded', '');
  const saved = agentService.detail(1, task.id);
  assert.equal(saved.artifacts.length, 1);
  assert.equal(saved.runs.length, 2);
  assert.equal(saved.task.status, 'queued');
  assert.equal(saved.task.displayStatus, 'waiting');
  const next = getConnection()
    .prepare("SELECT model FROM agent_runs WHERE task_id=? AND state='queued'")
    .get(task.id) as AgentRun;
  assert.equal(next.model, 'B');
});

test('a late foreground result honors end, while unverified cancellation stays interrupted', () => {
  for (const [state, expected] of [
    ['succeeded', 'completed'],
    ['interrupted', 'interrupted'],
  ] as const) {
    const task = agentService.create(1, execution('A'), {
      title: 'End',
      requirement: 'Write',
      criteria: 'Draft',
      requiresApproval: false,
    });
    const run = getConnection()
      .prepare(`UPDATE agent_runs SET state='active' WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`)
      .get(task.id) as AgentRun;
    agentService.change(1, task.id, { action: 'end', revision: 1 });
    assert.equal(agentService.detail(1, task.id).runs[0].endRequested, true);
    const endRow = getConnection()
      .prepare('SELECT end_requested, error FROM agent_runs WHERE id = ?')
      .get(run.id) as { end_requested: number; error: string };
    assert.deepEqual(endRow, { end_requested: 1, error: '' });
    settle(run, state, 'Stopped');
    const result = agentService.detail(1, task.id);
    assert.equal(result.task.status, expected);
    assert.equal(result.artifacts.length, 0);
  }
});

test('settings save persists preselected digest execution while ordinary summaries are disabled', async (t) => {
  const { saveValidatedSettings } = await import('../agent-actions.js');
  const { agentWorkspace } = await import('../agent-workspace.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('digest-preset','unused')").run().lastInsertRowid);
  t.mock.method(agentWorkspace, 'syncSettings', async () => {});
  t.mock.method(sessionControlService, 'validateModel', async () => 'main/model');
  const digest = { enabled: false, provider: 'pi', model: 'fixture/light', effort: 'medium' };
  await saveValidatedSettings(owner, { ...execution('main/model'), digest, requestId: 'preselect' });
  const persisted = agentService.settings(owner).digest;
  assert.ok(persisted);
  assert.deepEqual({ enabled: persisted.enabled, provider: persisted.provider, model: persisted.model, effort: persisted.effort }, digest);
});

test('assistant name is owner-scoped, bounded after trim and reused for creation, retries and notifications', async (t) => {
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const { buildNotificationPayload, registerAssistantNotificationTitleResolver } = await import('@/modules/notifications/index.js');
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const { connectedClients } = await import('@/modules/websocket/index.js');
  const { saveValidatedSettings } = await import('../agent-actions.js');
  const { ensureRuntimeSession, assistantNotificationTitle } = await import('../agent-session.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('name-owner','unused')").run().lastInsertRowid);
  userPreferencesDb.savePreferences(owner, { userLanguage: 'zh-CN' });
  personalAgentDb.saveSettingsJson(owner, '{}'); // Existing record without a name.
  assert.equal(agentService.settings(owner).name, '');
  assert.equal(agentService.displayName(owner), '我的助理');
  const events: string[] = [];
  const client = { userId: owner, readyState: 1, send: (frame: string) => events.push(frame) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  assert.equal((await saveValidatedSettings(owner, { name: '  小维  ', requestId: 'rename' })).name, '小维');
  assert.deepEqual(events.map(frame => JSON.parse(frame)), [{ kind: 'assistant_settings_changed', executionChanged: false }]);
  for (const invalid of [null, 42, '名'.repeat(41)]) {
    await assert.rejects(saveValidatedSettings(owner, { name: invalid, requestId: 'invalid' }), AssistantError);
  }
  assert.equal(agentService.settings(owner).name, '小维');
  assert.equal(events.length, 1);

  t.mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: 'fixture', OPTIONS: [{ value: 'fixture', label: 'Fixture' }],
  }));
  const binding = agentService.ensureAgentSession(owner, '', execution('fixture'));
  const sessionId = await ensureRuntimeSession(owner, binding);
  assert.equal(sessionsDb.getSessionName(sessionId, 'opencode'), '小维');
  registerAssistantNotificationTitleResolver(assistantNotificationTitle);
  const notification = () => buildNotificationPayload({ provider: 'opencode', sessionId, code: 'run.stopped' }, owner);
  const nextName = '🤖'.repeat(40);
  assert.equal(agentService.saveSettings(owner, { name: ' ' + nextName + ' ' }).name, nextName);
  assert.equal(notification().title, nextName);
  // Simulate allocation retry: the creation receipt must still match the original request.
  db.prepare('UPDATE agent_sessions SET session_id=NULL WHERE id=?').run(binding);
  assert.equal(await ensureRuntimeSession(owner, binding), sessionId);
  assert.equal(agentService.saveSettings(owner, { name: '   ' }).name, '');
  assert.equal(notification().title, '我的助理');
  sessionsDb.updateSessionCustomName(sessionId, 'Manual');
  assert.equal(notification().title, 'Manual');
  assert.equal(assistantNotificationTitle(1, sessionId, 'opencode'), null);
});

test('opening a bound chat reuses its session and native sends use an owner-scoped MCP capability', async () => {
  const { openAssistantSession, runAssistantChat } = await import('../agent-session.js');
  const { sessionControlDb, sessionsDb } = await import(
    '@/modules/database/index.js'
  );
  const { resolveActiveAssistantContext } = await import('@/modules/providers/index.js');
  agentService.saveSettings(1, { model: 'test-chat-model', profile: 'test profile' });
  const id = agentService.ensureAgentSession(1, '', execution('test-chat-model'));
  const db = getConnection();
  const { directory } = db.prepare('SELECT directory FROM agent_sessions WHERE id=?').get(id) as {
    directory: string;
  };
  const sessionId = 'bound-native-chat';
  sessionsDb.createAppSession(sessionId, 'opencode', directory);
  db.prepare('UPDATE agent_sessions SET session_id=? WHERE id=?').run(sessionId, id);
  assert.deepEqual(await openAssistantSession(1), { sessionId, execution: execution('test-chat-model'), initialTitle: undefined });
  assert.throws(() => agentService.saveSettings(1, { provider: 'opencode', permissionMode: 'auto' }), AssistantError);
  const generation = () => db.prepare("SELECT count(*) AS count FROM agent_sessions WHERE owner=1 AND task_id IS NULL").get();
  const beforeRename = generation();
  agentService.saveSettings(1, { name: '小维' });
  assert.equal((await openAssistantSession(1)).sessionId, sessionId);
  assert.deepEqual(generation(), beforeRename);
  agentService.saveSettings(1, { permissionMode: 'plan' });
  assert.equal((await openAssistantSession(1)).sessionId, sessionId);
  assert.equal(sessionsDb.getPermissionMode(sessionId), 'plan');
  assert.equal(sessionsDb.canAccessSession(sessionId, 2), false);
  const writer = { userId: 1, send() {} };
  await assert.rejects(runAssistantChat(sessionId, 2, 'private', writer, async () => {}));
  await runAssistantChat(sessionId, 1, 'Hello', writer, async (output, selection) => {
    assert.equal(selection.permissionMode, 'plan');
    const context = resolveActiveAssistantContext(directory, sessionId);
    assert.equal(JSON.parse(context!.context!).profile, 'test profile');
    assert.equal(JSON.parse(context!.context!).assistantName, '小维');
    assert.match(context!.capability, /^[a-f0-9]{64}$/);
    output.send(
      createNormalizedMessage({
        sessionId,
        provider: 'opencode',
        kind: 'text',
        role: 'assistant',
        content: 'Welcome',
      }),
    );
    output.send(
      createNormalizedMessage({
        sessionId,
        provider: 'opencode',
        kind: 'status',
        text: 'token_budget',
        tokenBudget: { used: 420, cumulative: { used: 420, cost: 0.012 } },
      }),
    );
    output.send(createNormalizedMessage({ sessionId, provider: 'opencode', kind: 'complete', exitCode: 0 }));
  });
  const row = db
    .prepare('SELECT submission_id AS submission, tokens_used, cost_usd FROM agent_runs WHERE session_id=?')
    .get(sessionId) as {
    submission: string;
    tokens_used: number | null;
    cost_usd: number | null;
  };
  assert.equal(sessionControlDb.get(row.submission, 1)?.state, 'succeeded');
  assert.equal(row.tokens_used, 420);
  assert.equal(row.cost_usd, 0.012);
  assert.throws(() => resolveActiveAssistantContext(directory, sessionId));
});

test('executor switches preserve earlier run settings while effort changes resume the task binding', () => {
  const initial = { provider: 'codex' as const, model: 'shared-name', effort: 'high', permissionMode: 'plan' };
  const task = agentService.create(1, initial, {
    title: 'Independent execution',
    requirement: 'Draft',
    criteria: 'Text',
    requiresApproval: true,
  });
  agentService.saveSettings(1, { provider: 'opencode', model: 'another-model' });
  assert.equal(agentService.task(1, task.id).provider, 'codex');
  const change = (revision: number, input: Partial<AgentExecution>) =>
    agentService.change(1, task.id, { revision, action: 'execution', ...input });
  const low = change(task.revision, { effort: 'low', permissionMode: 'bypassPermissions' });
  agentService.reply(1, task.id, { revision: low.revision, body: 'Second draft' });
  const switched = change(low.revision + 1, { provider: 'opencode', model: initial.model, effort: '' });
  agentService.reply(1, task.id, { revision: switched.revision, body: 'Third draft' });
  const runs = getConnection()
    .prepare('SELECT provider,model,effort,permission_mode AS permissionMode,agent_session_id AS binding FROM agent_runs WHERE task_id=? ORDER BY seq')
    .all(task.id) as (AgentExecution & { binding: string })[];
  assert.deepEqual(
    runs.map(({ provider, model, effort }) => [provider, model, effort]),
    [
      ['codex', 'shared-name', 'high'],
      ['codex', 'shared-name', 'low'],
      ['opencode', 'shared-name', ''],
    ],
  );
  assert.deepEqual(runs.map(run => run.permissionMode), ['plan', 'bypassPermissions', 'default']);
  assert.equal(runs[0].binding, runs[1].binding);
  assert.notEqual(runs[1].binding, runs[2].binding);
});

test('workspace migration drains runs, preserves conflicts and task files, and snapshots subsequent changes', async t => {
  const fs = await import('node:fs/promises');
  const { agentWorkspace } = await import('../agent-workspace.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('workspace-owner','unused')").run().lastInsertRowid);
  const destination = await fs.realpath(await mkdtemp(path.join(tmpdir(),'assistant-destination-')));
  t.after(() => rm(destination,{recursive:true,force:true}));
  const initial = execution('native-model');
  const main = agentService.ensureAgentSession(owner,'',initial);
  const { directory } = db.prepare('SELECT directory FROM agent_sessions WHERE id=?').get(main) as {directory:string};
  sessionsDb.createAppSession('workspace-move-main','opencode',directory);
  db.prepare('UPDATE agent_sessions SET session_id=? WHERE id=?').run('workspace-move-main',main);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'notes.md'),'old notes');
  await fs.writeFile(path.join(destination,'notes.md'),'keep mine');
  const run = 'workspace-move-active-run';
  db.prepare(
    "INSERT INTO agent_runs(id,seq,owner,kind,task_id,revision,model,input,agent_session_id,state,provider,effort,permission_mode) VALUES (?,(SELECT COALESCE(MAX(seq),0)+1 FROM agent_runs),?,'main',NULL,1,?,'{}',?,'active',?,?,?)",
  ).run(run, owner, initial.model, main, initial.provider, initial.effort, initial.permissionMode);
  const job = agentService.create(owner,initial,{title:'Inherited',requirement:'Draft',criteria:'Text',requiresApproval:false});
  const external = agentService.create(owner,initial,{title:'External',requirement:'Draft',criteria:'Text',requiresApproval:false,cwd:root});
  assert.deepEqual((await agentWorkspace.preview(owner,destination)).conflicts,['notes.md']);
  await assert.rejects(agentWorkspace.request(owner,destination,''));
  await agentWorkspace.request(owner,destination,'',{'notes.md':'copied.md'});
  agentWorkspace.tick();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(agentWorkspace.status(owner).directory,'');
  assert.equal(agentWorkspace.status(owner).target,destination);
  db.prepare("UPDATE agent_runs SET state='succeeded' WHERE id=?").run(run);
  async function flush() {
    for (let i=0; i<200; i++) {
      agentWorkspace.tick();
      await new Promise(resolve=>setTimeout(resolve,10));
      const state=agentWorkspace.status(owner);
      assert.equal(state.error,'');
      if (state.directory && !state.target && state.saved===state.revision) return;
    }
    assert.fail('workspace did not finish syncing');
  }
  await flush();
  // The native session indexer may rediscover the transcript's original project after a resume.
  db.prepare('UPDATE sessions SET project_path=? WHERE session_id=?').run(directory,'workspace-move-main');
  assert.equal(sessionsDb.getSessionById('workspace-move-main')?.project_path,destination);
  const read = (name:string) => fs.readFile(path.join(destination,name),'utf8');
  assert.equal(await read('notes.md'),'keep mine');
  assert.equal(await read('copied.md'),'old notes');
  assert.equal(await fs.readFile(path.join(directory,'notes.md'),'utf8'),'old notes');
  const bindingPath = (task:string) => (db.prepare('SELECT b.cwd FROM agent_runs r JOIN agent_sessions b ON b.id=r.agent_session_id WHERE r.task_id=?').get(task) as {cwd:string}).cwd;
  assert.equal(bindingPath(job.id),destination);
  assert.equal(bindingPath(external.id),root);
  agentService.saveSettings(owner,{profile:'hello'});
  await agentWorkspace.syncSettings(owner);
  assert.equal(await read('.cloudcli-assistant/profile.md'),'hello');
  await assert.rejects(read('.cloudcli-assistant/assistant.json'));
  const syncTriggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'agent_sync_%'").all();
  assert.deepEqual(syncTriggers, []);
  await assert.rejects(agentWorkspace.preview(owner,path.join(destination,'child')),AssistantError);
  const second = await fs.realpath(await mkdtemp(path.join(tmpdir(),'assistant-next-')));
  t.after(() => rm(second,{recursive:true,force:true}));
  await agentWorkspace.request(owner,second,destination);
  closeConnection();
  await initializeDatabase();
  assert.equal(agentWorkspace.status(owner).target,second);
  await flush();
  assert.equal(agentWorkspace.status(owner).directory,second);
  assert.equal(await fs.readFile(path.join(second,'copied.md'),'utf8'),'old notes');
  assert.equal(await fs.readFile(path.join(second,'.cloudcli-assistant/profile.md'),'utf8'),'hello');
  assert.equal(await read('copied.md'),'old notes');
});

test('an obsolete Codex tool schema rotates once and preserves the old binding', () => {
  const selection = { ...execution('codex-tools'), provider: 'codex' as const };
  const old = agentService.ensureAgentSession(1, '', selection);
  getConnection().prepare('UPDATE agent_sessions SET legacy_tools=1 WHERE id=?').run(old);
  const fresh = agentService.ensureAgentSession(1, '', selection);
  assert.notEqual(fresh, old);
  assert.equal(agentService.ensureAgentSession(1, '', selection), fresh);
  assert.ok(getConnection().prepare('SELECT id FROM agent_sessions WHERE id=?').get(old));
});

test('task questions survive supplements, validate references, and deliver a text-only answer once', async () => {
  const { taskEvents, referencedEvent, taskContext } = await import('../agent-events.js');
  const db = getConnection();
  const item = agentService.create(1, execution('events'), {
    title: 'Delivery', requirement: 'Find a fact', criteria: 'Answer in chat', requiresApproval: false,
  });
  const claim = () => db.prepare(`UPDATE agent_runs SET state='active' WHERE id=(SELECT id FROM agent_runs WHERE task_id=? AND state='queued' ORDER BY seq LIMIT 1) RETURNING ${AGENT_RUN_COLS}`)
    .get(item.id) as AgentRun;
  const first = claim();
  reportResult(first, 'q1', { outcome: 'waiting', digest: 'Identified version ambiguity', question: 'Which version?', summary: 'Need version', artifacts: [] });
  settle(first, 'succeeded', '');
  const pending = agentService.task(1, item.id);
  const question = taskEvents(1, 0).find(event => event.task === item.id)!;
  assert.equal(question.run, pending.questionId);
  assert.equal(question.body, pending.question);
  const quote = '[Delivery](/assistant#assistant-event-' + question.id + ') keep it';
  assert.equal(referencedEvent(1, quote)?.reference, pending.questionId);
  assert.equal(referencedEvent(2, quote), undefined);
  agentService.reply(1, item.id, { revision: pending.revision, body: 'Keep it short' });
  assert.equal(agentService.task(1, item.id).questionId, pending.questionId);
  assert.ok(taskContext(1).questions.length);
  assert.equal(agentService.detail(1, item.id).task.displayStatus, 'waiting');
  const second = claim();
  reportResult(second, 'q2', { outcome: 'waiting', digest: '  ', question: 'Which version?', summary: 'Need version', artifacts: [] });
  settle(second, 'succeeded', '');
  const revised = agentService.task(1, item.id);
  assert.notEqual(revised.questionId, pending.questionId);
  assert.throws(() => agentService.reply(1, item.id, { revision: revised.revision, questionId: pending.questionId, body: 'v2' }));
  agentService.reply(1, item.id, { revision: revised.revision, questionId: revised.questionId, body: 'v2' });
  const final = claim();
  reportResult(final, 'done', { outcome: 'completed', summary: '42', artifacts: [] });
  settle(final, 'succeeded', '');
  settle(final, 'succeeded', '');
  assert.equal(agentService.task(1, item.id).status, 'completed');
  const deliveries = taskEvents(1, question.id).filter(event => event.task === item.id && event.kind === 'delivery');
  assert.equal(db.prepare('SELECT digest FROM agent_tasks WHERE id=?').pluck().get(item.id), 'Identified version ambiguity');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].body, '42');
  assert.deepEqual(taskEvents(2, 0), []);
  const interactionHistory = db
    .prepare('SELECT id, status FROM agent_interactions WHERE task_id = ? ORDER BY rowid ASC')
    .all(item.id);
  assert.deepEqual(interactionHistory, [
    { id: pending.questionId, status: 'cancelled' },
    { id: revised.questionId, status: 'answered' },
  ]);
});

test('Antigravity tasks sharing a directory receive separate turn capabilities, revoked on recovery and completion', async () => {
  const { randomBytes } = await import('node:crypto');
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveAssistantContext } = await import('@/modules/providers/index.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const { handleAssistantMcpJsonRpc } = await import('../agent-mcp.js');
  const db = getConnection();
  function start(name: string) {
    const selection = { ...execution('acp-default'), provider: 'antigravity' as const };
    const task = agentService.create(1, selection, {
      title: name, requirement: name, criteria: 'Reply', requiresApproval: false,
    });
    const [run] = agentService.detail(1, task.id).runs;
    const session = `app-${task.id}`;
    sessionsDb.createAppSession(session, selection.provider, root);
    sessionsDb.assignOwner(session, 1);
    const { submissionId } = sessionControlService.enqueue(1, session, name);
    sessionControlDb.transition(submissionId, ['queued'], 'running');
    const capability = randomBytes(32).toString('hex');
    db.prepare(`UPDATE agent_sessions SET session_id=?, cwd=? WHERE task_id=?`).run(session, root, task.id);
    db.prepare(`UPDATE agent_runs SET session_id=?, submission_id=?, capability=?, state='active', reporting_mode='tools' WHERE id=?`)
      .run(session, submissionId, capability, run.id);
    db.prepare(`UPDATE agent_tasks SET status='running' WHERE id=?`).run(task.id);
    return { session, submissionId, task, capability };
  }
  const first = start('first credential');
  const second = start('second credential');
  const bind = (submission: string, session: string) =>
    dispatchIdentity.run(submission, () => resolveActiveAssistantContext(root, session, true));
  const list = (token: string) => handleAssistantMcpJsonRpc(token, { id: 1, method: 'tools/list' });
  assert.throws(() => bind(first.submissionId, second.session));
  for (const turn of [first, second]) {
    const bound = bind(turn.submissionId, turn.session);
    assert.equal(bound?.task, turn.task.id);
    assert.equal(bound.capability, turn.capability);
    assert.equal(JSON.parse(bound.context!).task.id, turn.task.id);
    const tools = (await list(bound.capability)).payload?.result?.tools as Array<{ name: string }>;
    assert.deepEqual(tools.map(tool => tool.name), ['notify_user', 'ask_user', 'deliver_result']);
  }
  sessionControlDb.transition(first.submissionId, ['running'], 'interrupted');
  resumeAssistantRun(first.session, 'Continue without repeating finished work.');
  assert.equal((await list(first.capability)).status, 401);
  assert.throws(() => bind(first.submissionId, first.session));
  const [replacement] = sessionControlDb.queued().filter(row => row.sessionId === first.session);
  assert.throws(() => bind(replacement.submissionId, first.session));
  sessionControlDb.transition(replacement.submissionId, ['queued'], 'running');
  const resumed = bind(replacement.submissionId, first.session)!;
  assert.notEqual(resumed.capability, first.capability);
  assert.equal(JSON.parse(resumed.context!).restartInstruction, replacement.content);
  assert.equal((await list(second.capability)).status, 200);
  sessionControlDb.transition(replacement.submissionId, ['running'], 'succeeded');
  assert.equal((await list(resumed.capability)).status, 401);
});

test('a bound task can report after its submission ends and retry a delivered occurrence', async () => {
  const { default: express } = await import('express');
  const { randomBytes } = await import('node:crypto');
  const { agentMcpRouter } = await import('../agent-mcp.routes.js');
  const { taskEvents } = await import('../agent-events.js');
  const row = agentService.create(1, execution('background'), {
    title: 'Background task', requirement: 'Check later', criteria: 'Notify', requiresApproval: false,
  });
  const db = getConnection();
  sessionsDb.createAppSession('background', 'opencode', root);
  const run = db.prepare(`UPDATE agent_runs SET state='active',session_id='background',reporting_mode='tools',input=json_set(input,'$.reporting','tools') WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`).get(row.id) as AgentRun;
  const capability = randomBytes(32).toString('hex');
  db.prepare("UPDATE agent_sessions SET session_id='background',report_token=? WHERE id=?").run(capability, run.agentSessionId);
  db.prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(row.id);
  settle(run, 'succeeded', '{"outcome":"completed","summary":"only setup","artifacts":[]}');
  const events = () => taskEvents(1, 0).filter(e => e.task === row.id);
  assert.equal(events().length, 0);
  assert.equal(agentService.task(1,row.id).status,'running');
  assert.equal(agentService.detail(1, row.id).task.displayStatus, 'awaitingResult');
  const app = express();
  app.use(express.json(), agentMcpRouter());
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const call = async (name: string, args: object) => {
      const response = await fetch('http://127.0.0.1:' + address.port, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + capability },
        body: JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args} }),
      });
      return (await response.json() as { result: { isError?: boolean } }).result;
    };
    assert.ok((await call('list_tasks', {})).isError);
    const progress = {eventKey:'observed-1',message:'still monitoring'};
    await call('notify_user', progress);
    await call('notify_user', progress);
    const result = {eventKey:'alarm-1',summary:'Time is up',digest:'Monitoring finished',
      files: Array.from({ length: 13 }, (_, i) => ({ path: path.join(root, `file-${i}.md`), change: 'created' })),
      artifacts: [{ title: 'file-0.md', body: 'duplicate label' }, { title: 'Checklist', body: 'finished' }] };
    assert.ok((await call('deliver_result', { ...result, digest: 'x'.repeat(401) })).isError);
    const receipt = await call('deliver_result', result);
    assert.ok(!receipt.isError);
    assert.deepEqual(await call('deliver_result', result), receipt);
    const { agentDigestService } = await import('../agent-digest.service.js');
    const [delivery] = agentDigestService.list(1, { query: 'file-9.md', kind: 'task' }).items;
    assert.equal(delivery.summary, result.digest);
    assert.equal(delivery.artifacts.length, 12);
    assert.equal(new Set(delivery.artifacts).size, 12);
    assert.ok(delivery.artifacts.includes('Checklist'));
    assert.ok(delivery.artifacts.includes('file-0.md'));
    assert.deepEqual(Object.keys(delivery).sort(), ['kind','refId','sessionId','provider','projectPath','title',
      'status','summary','openItems','lastActivityAt','link','artifacts'].sort());
    assert.ok((await call('notify_user', {message:'late'})).isError);
    assert.deepEqual(events().map(e=>e.kind), ['progress','delivery']);
    assert.equal(agentService.task(1,row.id).status,'completed');
  } finally {
    server.close();
  }
});

test('deleting a task drains its run and keeps its conversation, reported files and artifact versions', async () => {
  const { readFile, mkdir } = await import('node:fs/promises');
  const { reportResult } = await import('../agent-results.js');
  const { taskEvents } = await import('../agent-events.js');
  const { processTaskDeletions } = await import('../agent-deletion.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('deletion-owner','unused')").run().lastInsertRowid);
  const item = agentService.create(owner, execution('test'), {
    title: 'Draft', requirement: 'Write', criteria: 'Return two versions', requiresApproval: false,
  });
  const run = db.prepare(`UPDATE agent_runs SET state='active' WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`).get(item.id) as AgentRun;
  const agentSession = db.prepare('SELECT directory FROM agent_sessions WHERE id=?').get(run.agentSessionId) as { directory: string };
  await mkdir(agentSession.directory, { recursive: true });
  const original = path.join(agentSession.directory, 'draft.txt');
  await writeFile(original, 'original');
  const files = [{ path: original, change: 'created' }];
  const artifacts = ['first', 'second'].map(body => ({ title: 'Draft', body }));
  reportResult(run, 'draft', { summary: 'Ready', outcome: 'completed', artifacts, files });
  const revision = agentService.task(owner, item.id).revision;
  assert.throws(() => agentService.change(1, item.id, { revision, action: 'delete' }));
  assert.throws(() => agentService.change(owner, item.id, { revision: revision - 1, action: 'delete' }));
  agentService.change(owner, item.id, { revision, action: 'delete' });
  await processTaskDeletions();
  assert.equal(agentService.task(owner, item.id).status, 'stopping');
  settle(run, 'cancelled', '');
  await processTaskDeletions();
  assert.deepEqual(agentService.list(owner), []);
  assert.throws(() => agentService.detail(owner, item.id));
  const [event] = taskEvents(owner, 0);
  assert.equal(event.deleted, 1);
  assert.deepEqual(event.files, files);
  assert.deepEqual(await Promise.all(event.artifacts.map(file => readFile(file.path!, 'utf8'))), ['first', 'second']);
  assert.equal(await readFile(original, 'utf8'), 'original');
  await processTaskDeletions();
  assert.equal(taskEvents(owner, 0).length, 1);
});

test('restart continues an unfinished task once with its original session, execution settings and reporting tools', async t => {
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveAssistantContext, sessionsService } = await import('@/modules/providers/index.js');
  const { registerAssistantRestartResumer, resumeSessionsAfterRestart, sessionControlService } = await import('@/modules/session-control/index.js');
  registerAssistantRestartResumer(resumeAssistantRun);
  t.after(() => registerAssistantRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: [{ kind: 'text', content: 'work started' }] }));
  const db = getConnection();
  const selection = { ...execution('restart-model'), effort: 'high' };
  function activeTask(status = 'running', reported = false) {
    const task = agentService.create(1, selection, {
      title: 'Restart probe', requirement: 'Finish once', criteria: 'Deliver', requiresApproval: false,
    });
    const session = 'app-' + task.id;
    const run = db.prepare(`SELECT ${AGENT_RUN_COLS} FROM agent_runs WHERE task_id=?`).get(task.id) as AgentRun;
    sessionsDb.createAppSession(session, 'opencode', root);
    sessionsDb.assignProviderSessionId(session, 'native-' + task.id);
    const prior = sessionControlService.enqueue(1, session, 'Original request');
    sessionControlDb.transition(prior.submissionId, ['queued'], 'failed', null, 'Provider did not complete successfully.');
    db.prepare('UPDATE agent_tasks SET status=? WHERE id=?').run(status, task.id);
    db.prepare('UPDATE agent_sessions SET session_id=?, cwd=? WHERE id=?').run(session, root, run.agentSessionId);
    db.prepare(`UPDATE agent_runs SET session_id=?, submission_id=?, state='active', reported=?,
      reporting_mode='tools', input=json_set(input,'$.reporting','tools') WHERE id=?`)
      .run(session, prior.submissionId, Number(reported), run.id);
    sessionsDb.setResumeAfterRestart(session, true);
    return { task, session, run, prior };
  }

  const active = activeTask();
  const followup = activeTask();
  agentService.reply(1, followup.task.id, { body: 'Continue using the revised instructions', revision: 1 });
  const skipped = [activeTask('paused'), activeTask('waiting', true), activeTask('completed', true), activeTask('stopping')];
  const unrelated = activeTask();
  sessionsDb.setResumeAfterRestart(unrelated.session, false);
  await resumeSessionsAfterRestart();
  await resumeSessionsAfterRestart();
  const submissions = sessionControlDb.queued().filter(row => row.sessionId === active.session);
  assert.equal(submissions.length, 1);
  const [resume] = submissions;
  assert.match(resume.content, /服务重启中断/);
  assert.equal(resume.options.model, selection.model);
  assert.equal(resume.options.effort, selection.effort);
  assert.equal(resume.options.permissionMode, selection.permissionMode);
  const detail = agentService.detail(1, active.task.id);
  assert.equal(detail.task.status, 'running');
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0].id, active.run.id);
  assert.equal(detail.runs[0].submission, resume.submissionId);
  const assistantCtx = dispatchIdentity.run(resume.submissionId, () => resolveActiveAssistantContext(root, active.session));
  assert.equal(assistantCtx?.task, active.task.id);
  assert.ok(assistantCtx?.capability);
  assert.equal(sessionControlDb.get(active.prior.submissionId, 1)?.state, 'failed');
  assert.deepEqual(agentService.detail(1, followup.task.id).runs.map(run => run.state).sort(), ['interrupted', 'queued']);
  for (const item of [followup, unrelated, ...skipped]) {
    assert.equal(sessionControlDb.queued().some(row => row.sessionId === item.session), false);
  }
});

test('restart reattaches a main conversation to its existing context and tool receipts', async t => {
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveAssistantContext, sessionsService } = await import('@/modules/providers/index.js');
  const { registerAssistantRestartResumer, resumeSessionsAfterRestart, sessionControlService } = await import('@/modules/session-control/index.js');
  registerAssistantRestartResumer(resumeAssistantRun);
  t.after(() => registerAssistantRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: [{ kind: 'text', content: 'Original question' }] }));
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('restart-main','unused')").run().lastInsertRowid);
  const session = 'restart-main-session';
  const restartExec = execution('restart-main');
  const restartAgentSession = agentService.ensureAgentSession(owner, '', restartExec);
  const run = 'restart-main-active-run';
  db.prepare(
    "INSERT INTO agent_runs(id,seq,owner,kind,task_id,revision,model,input,agent_session_id,state,provider,effort,permission_mode) VALUES (?,(SELECT COALESCE(MAX(seq),0)+1 FROM agent_runs),?,'main',NULL,1,?,?,?,'active',?,?,?)",
  ).run(
    run,
    owner,
    restartExec.model,
    JSON.stringify({ request: 'Original question', authorizedSources: [] }),
    restartAgentSession,
    restartExec.provider,
    restartExec.effort,
    restartExec.permissionMode,
  );
  sessionsDb.createAppSession(session, 'opencode', root);
  sessionsDb.assignProviderSessionId(session, 'native-main');
  const original = sessionControlService.enqueue(owner, session, 'Original question');
  sessionControlDb.transition(original.submissionId, ['queued'], 'interrupted');
  db.prepare('UPDATE agent_sessions SET session_id=?, cwd=? WHERE owner=?').run(session, root, owner);
  db.prepare(`UPDATE agent_runs SET state='active', session_id=?, submission_id=?,
    input=json_set(input,'$.authorizedSources',json('[]')) WHERE id=?`).run(session, original.submissionId, run);
  sessionsDb.setResumeAfterRestart(session, true);
  await resumeSessionsAfterRestart();
  const [next] = sessionControlDb.queued().filter(row => row.sessionId === session);
  assert.equal(next.userId, owner);
  const assistantCtx = dispatchIdentity.run(next.submissionId, () => resolveActiveAssistantContext(root, session));
  assert.ok(assistantCtx?.capability);
  const context = JSON.parse(assistantCtx.context!);
  assert.equal(context.request, 'Original question');
  assert.equal(context.restartInstruction, next.content);
  assert.equal(sessionControlDb.get(original.submissionId, owner)?.state, 'interrupted');
});

test('a revision reuses the delivered task and binding; cancellation requires explicit reopening', () => {
  const item = agentService.create(1, execution('revision'), {
    title: 'Research', requirement: 'Compare support', criteria: 'Report', requiresApproval: false,
  });
  const db = getConnection();
  const first = db.prepare(`SELECT ${AGENT_RUN_COLS} FROM agent_runs WHERE task_id=?`).get(item.id) as AgentRun;
  db.prepare("UPDATE agent_runs SET state='active' WHERE id=?").run(first.id);
  reportResult(first, 'r1', { outcome: 'completed', summary: 'First report', artifacts: [{ title: 'Report', body: 'Original' }] });
  settle(first, 'succeeded', '');
  const delivered = agentService.task(1, item.id);
  const revised = agentService.reply(1, item.id, {revision:delivered.revision,body:'Add mobile support'});
  const next = db.prepare(`SELECT ${AGENT_RUN_COLS} FROM agent_runs WHERE id=?`).get(revised.run) as AgentRun;
  assert.equal(next.agentSessionId, first.agentSessionId);
  assert.equal(agentService.detail(1, item.id).artifacts[0].body, 'Original');
  const stopped = agentService.change(1, item.id, {action:'stop',revision:next.revision});
  assert.throws(() => agentService.reply(1,item.id,{revision:stopped.revision,body:'Add more'}));
  agentService.reply(1,item.id,{revision:stopped.revision,body:'Resume research',reopen:true});
  assert.equal(agentService.task(1,item.id).status,'queued');
});

test('recurring checks coalesce downtime, reuse the task, respect pause and stop at cancellation', async () => {
  const {queueDueChecks} = await import('../agent.service.js');
  const item = agentService.create(1, execution('tracking'), {
    title:'Monitor support', requirement:'Check changes', criteria:'Report new support', requiresApproval:false,
    cron:'0 9 * * *', timezone:'Asia/Shanghai',
  });
  const db = getConnection();
  const label = () => agentService.detail(1, item.id).task.displayStatus;
  assert.equal(label(), 'queued'); // The initial check is immediate, despite the future cron.
  const finish = () => db.prepare("UPDATE agent_runs SET state='succeeded' WHERE task_id=?").run(item.id);
  finish();
  db.prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(item.id);
  assert.equal(label(), 'scheduled');
  const after = new Date(item.nextCheck! + 7 * 86400000);
  queueDueChecks(after);
  queueDueChecks(after);
  const runs = agentService.detail(1,item.id).runs;
  assert.equal(runs.length,2);
  assert.equal(runs[0].scheduledFor,new Date(item.nextCheck!).toISOString());
  const triggerLink = db
    .prepare('SELECT r.trigger_id, tr.id AS expected_id FROM agent_runs r JOIN agent_triggers tr ON tr.task_id = r.task_id WHERE r.id = ?')
    .get(runs[0].id) as { trigger_id: string | null; expected_id: string };
  assert.equal(triggerLink.trigger_id, triggerLink.expected_id);
  assert.equal(label(), 'queued'); // The next cron has already advanced.
  const triggeredRun = db
    .prepare(`UPDATE agent_runs SET state='active', started_at=CURRENT_TIMESTAMP, reporting_mode='tools' WHERE id=? RETURNING ${AGENT_RUN_COLS}`)
    .get(runs[0].id) as AgentRun;
  assert.equal(label(), 'running');
  settle(triggeredRun, 'succeeded', '', { tokensUsed: 320, costUsd: 0.015 });
  assert.equal(label(), 'scheduled');
  const triggerHealth = db
    .prepare('SELECT last_succeeded_at, last_error FROM agent_triggers WHERE id = ?')
    .get(triggerLink.expected_id) as { last_succeeded_at: number | null; last_error: string | null };
  assert.ok(triggerHealth.last_succeeded_at && triggerHealth.last_succeeded_at > 0);
  assert.equal(triggerHealth.last_error, null);
  const settledUsage = db
    .prepare('SELECT tokens_used, cost_usd FROM agent_runs WHERE id = ?')
    .get(runs[0].id) as { tokens_used: number | null; cost_usd: number | null };
  assert.deepEqual(settledUsage, { tokens_used: 320, cost_usd: 0.015 });
  const current = agentService.task(1,item.id);
  assert.ok(current.nextCheck! > after.getTime());
  const revised = agentService.change(1,item.id,{action:'reschedule',revision:current.revision,cron:'0 9 * * 1',timezone:'Asia/Shanghai'});
  assert.equal(revised.trackingCron,'0 9 * * 1');
  const paused = agentService.change(1,item.id,{action:'pause',revision:revised.revision});
  assert.equal(label(), 'paused');
  finish();
  queueDueChecks(new Date(revised.nextCheck! + 1000));
  assert.equal(agentService.detail(1,item.id).runs.length,2);
  const stopped = agentService.change(1,item.id,{action:'stop',revision:paused.revision});
  assert.equal(stopped.nextCheck,0);
  assert.equal(label(), 'stopped');
  queueDueChecks(after);
  assert.equal(agentService.detail(1,item.id).runs.length,2);
});

test('background reporting uses one static helper script with separate private token files and cleans up on deletion', async () => {
  const { readFile, stat, writeFile } = await import('node:fs/promises');
  const { randomBytes } = await import('node:crypto');
  const { getDatabasePath } = await import('@/modules/database/index.js');
  const { backgroundReportInstructions, cleanupReportClient } = await import('../agent-report.js');
  const session = 'report-static-test';
  const token = randomBytes(32).toString('hex');
  const dir = path.join(path.dirname(getDatabasePath()), 'assistant-report-clients');
  const legacyFile = path.join(dir, `${session}.cjs`);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(legacyFile, '// legacy');
  const instructions = await backgroundReportInstructions(session, token);
  assert.ok(!instructions.includes(token), 'bearer token must never be embedded in prompt instructions');
  assert.ok(instructions.includes('report.cjs'));
  const script = await readFile(path.join(dir, 'report.cjs'), 'utf8');
  assert.ok(!script.includes(token), 'bearer token must never be embedded in static helper script');
  assert.equal((await readFile(path.join(dir, `${session}.token`), 'utf8')).trim(), token);
  await assert.rejects(stat(legacyFile), { code: 'ENOENT' });
  await cleanupReportClient(session);
  await assert.rejects(stat(path.join(dir, `${session}.token`)), { code: 'ENOENT' });
});

test('deleting a task with artifacts before configuring a custom workspace still allows preview and migration', async (t) => {
  const fs = await import('node:fs/promises');
  const { agentWorkspace } = await import('../agent-workspace.js');
  const { processTaskDeletions } = await import('../agent-deletion.js');
  const { assistantArtifactPath } = await import('../agent-paths.js');
  const db = getConnection();

  const owner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('pre-workspace-delete-owner','unused')").run().lastInsertRowid,
  );
  const destination = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'assistant-pre-delete-dest-')));
  t.after(() => rm(destination, { recursive: true, force: true }));

  const item = agentService.create(owner, execution('pre-workspace'), {
    title: 'Early artifact task',
    requirement: 'Produce report',
    criteria: 'Save artifact',
    requiresApproval: false,
  });
  const run = db.prepare(`UPDATE agent_runs SET state='active' WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`).get(item.id) as AgentRun;
  const agentSession = db.prepare('SELECT directory FROM agent_sessions WHERE id=?').get(run.agentSessionId) as { directory: string };
  await fs.mkdir(agentSession.directory, { recursive: true });
  await fs.writeFile(path.join(agentSession.directory, 'work.txt'), 'keep me');
  reportResult(run, 'early-art', {
    outcome: 'completed',
    summary: 'Done',
    artifacts: [{ title: 'Report', body: 'preserved artifact body' }],
  });
  settle(run, 'succeeded', '');

  const revision = agentService.task(owner, item.id).revision;
  agentService.change(owner, item.id, { revision, action: 'delete' });
  await processTaskDeletions();
  assert.equal(agentWorkspace.status(owner).directory, '');
  assert.equal(await fs.readFile(assistantArtifactPath(agentSession.directory, item.id, 1), 'utf8'), 'preserved artifact body');

  const preview = await agentWorkspace.preview(owner, destination);
  assert.ok(!preview.files.some((file) => file.includes('.cloudcli-assistant')));
  await agentWorkspace.request(owner, destination, '');
  for (let i = 0; i < 200; i++) {
    agentWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = agentWorkspace.status(owner);
    assert.equal(state.error, '');
    if (state.directory === destination && !state.target && state.saved === state.revision) break;
  }
  assert.equal(agentWorkspace.status(owner).directory, destination);
  assert.equal(await fs.readFile(assistantArtifactPath(destination, item.id, 1), 'utf8'), 'preserved artifact body');

  // An unrecognized `.cloudcli-assistant` directory in a legacy source must still fail preview.
  const rogueOwner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('rogue-meta-owner','unused')").run().lastInsertRowid,
  );
  const rogueDest = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'assistant-rogue-dest-')));
  t.after(() => rm(rogueDest, { recursive: true, force: true }));
  const rogueSession = agentService.ensureAgentSession(rogueOwner, '', execution('rogue'));
  const { directory: rogueDir } = db.prepare('SELECT directory FROM agent_sessions WHERE id=?').get(rogueSession) as { directory: string };
  await fs.mkdir(path.join(rogueDir, '.cloudcli-assistant'), { recursive: true });
  await fs.writeFile(path.join(rogueDir, '.cloudcli-assistant', 'identity'), 'not-this-owner');
  await assert.rejects(agentWorkspace.preview(rogueOwner, rogueDest));
});

test('artifact paths are omitted while a workspace move is active and restored once migration completes', async (t) => {
  const fs = await import('node:fs/promises');
  const { agentWorkspace } = await import('../agent-workspace.js');
  const { taskEvents } = await import('../agent-events.js');
  const { assistantArtifactPath } = await import('../agent-paths.js');
  const db = getConnection();

  const owner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('move-artifact-owner','unused')").run().lastInsertRowid,
  );
  const firstDir = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'assistant-move-a-')));
  const secondDir = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'assistant-move-b-')));
  t.after(() => Promise.all([rm(firstDir, { recursive: true, force: true }), rm(secondDir, { recursive: true, force: true })]));

  await agentWorkspace.request(owner, firstDir, '');
  for (let i = 0; i < 200; i++) {
    agentWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = agentWorkspace.status(owner);
    if (state.directory === firstDir && !state.target) break;
  }
  assert.equal(agentWorkspace.status(owner).directory, firstDir);

  const item = agentService.create(owner, execution('move-art'), {
    title: 'In-flight artifact',
    requirement: 'Write report',
    criteria: 'Deliver',
    requiresApproval: false,
  });
  const run = db.prepare(`UPDATE agent_runs SET state='active' WHERE task_id=? RETURNING ${AGENT_RUN_COLS}`).get(item.id) as AgentRun;

  // Request a move while the run is active so `row.target` stays set until the run settles.
  await agentWorkspace.request(owner, secondDir, firstDir);
  reportResult(run, 'during-move', {
    outcome: 'completed',
    summary: 'Ready',
    artifacts: [{ title: 'Report', body: 'created during move' }],
  });

  // `writeArtifact` skipped the old directory while `target` is active; detail & events must not expose a broken path.
  assert.equal(agentService.detail(owner, item.id).artifacts[0].path, undefined);
  assert.equal(taskEvents(owner, 0).find((event) => event.task === item.id)?.artifacts[0]?.path, undefined);

  settle(run, 'succeeded', '');
  for (let i = 0; i < 200; i++) {
    agentWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = agentWorkspace.status(owner);
    assert.equal(state.error, '');
    if (state.directory === secondDir && !state.target) break;
  }
  const expectedPath = assistantArtifactPath(secondDir, item.id, 1);
  assert.equal(agentService.detail(owner, item.id).artifacts[0].path, expectedPath);
  assert.equal(taskEvents(owner, 0).find((event) => event.task === item.id)?.artifacts[0]?.path, expectedPath);
  assert.equal(await fs.readFile(expectedPath, 'utf8'), 'created during move');
});

test('list and detail distinguish due, queued and started reminders with one execution slot', async () => {
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const { queueDueChecks } = await import('../agent.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('display-status','unused')").run().lastInsertRowid);
  agentService.saveSettings(owner, { maxConcurrentRuns: 1 });
  const args = { title: 'Repair', requirement: 'Fix', criteria: 'Done', requiresApproval: false };
  const repair = agentService.create(owner, execution('fixture'), args);
  const runAt = new Date(Date.now() + 60_000).toISOString();
  const reminder = agentService.create(owner, execution('fixture'), { ...args, title: 'Reminder', runAt });

  function check(id: string, expected: string) {
    assert.equal(agentService.list(owner).find(task => task.id === id)?.displayStatus, expected);
    assert.equal(agentService.detail(owner, id).task.displayStatus, expected);
  }
  function claim(id: string) {
    const run = personalAgentDb.listEligibleRuns().find(row => row.task === id && row.state === 'queued');
    assert.ok(run);
    assert.ok(personalAgentDb.claimQueuedRun(run.id, run.input, 'fixture-token'));
    personalAgentDb.markTaskRunningIfQueued(id);
    return run;
  }

  check(repair.id, 'queued');
  const active = claim(repair.id);
  check(repair.id, 'running');
  check(reminder.id, 'scheduled');
  const due = Date.now() - 1;
  db.prepare('UPDATE agent_triggers SET next_fire_at = ? WHERE task_id = ?').run(due, reminder.id);
  check(reminder.id, 'queued'); // Due, before the dispatcher has inserted a run.
  queueDueChecks(new Date(due));
  assert.equal(agentService.task(owner, reminder.id).status, 'running');
  assert.ok(!personalAgentDb.listEligibleRuns().some(run => run.task === reminder.id));
  check(reminder.id, 'queued');
  check(repair.id, 'running');
  reportResult(active, 'repair-done', { outcome: 'completed', summary: 'Done', artifacts: [] });
  check(repair.id, 'completed'); // The executor has not released the slot yet.
  settle(active, 'succeeded', '');
  claim(reminder.id);
  check(reminder.id, 'running');
});

test('one-shot runAt reminder waits until due, supports reschedule/pause/resume, and fires once at high priority', async () => {
  const { queueDueChecks } = await import('../agent.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-once-owner','unused')").run().lastInsertRowid);
  const runAt = new Date(Date.now() + 3600_000).toISOString();
  const item = agentService.create(owner, execution('once-model'), {
    title: 'One-shot reminder',
    requirement: 'Remind me to send invoice',
    criteria: 'Deliver reminder',
    requiresApproval: false,
    runAt,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(item.status, 'running');
  assert.equal(item.nextCheck, Date.parse(runAt));
  assert.equal(agentService.detail(owner, item.id).runs.length, 0);
  assert.equal(agentService.detail(owner, item.id).triggers?.[0]?.kind, 'once');

  const later = new Date(Date.now() + 7200_000).toISOString();
  const rescheduled = agentService.change(owner, item.id, {
    action: 'reschedule',
    revision: item.revision,
    runAt: later,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(rescheduled.nextCheck, Date.parse(later));

  const paused = agentService.change(owner, item.id, { action: 'pause', revision: rescheduled.revision });
  assert.equal(paused.status, 'paused');
  const resumed = agentService.change(owner, item.id, { action: 'resume', revision: paused.revision });
  assert.equal(resumed.status, 'running');

  queueDueChecks(new Date(Date.parse(later) - 1000));
  assert.equal(agentService.detail(owner, item.id).runs.length, 0);

  queueDueChecks(new Date(Date.parse(later) + 1000));
  queueDueChecks(new Date(Date.parse(later) + 5000));
  const detail = agentService.detail(owner, item.id);
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0].scheduledFor, later);
  assert.equal(detail.task.nextCheck, 0);
  assert.equal(detail.triggers?.[0]?.enabled, false);
  const priorityRow = db.prepare('SELECT priority FROM agent_runs WHERE id = ?').get(detail.runs[0].id) as { priority: number };
  assert.equal(priorityRow.priority, 80);
});

test('deadline escalates locally to inbox without model run when owner is paused or over daily budget, and empty heartbeat spends zero runs', async () => {
  const { queueDueChecks } = await import('../agent.service.js');
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-deadline-owner','unused')").run().lastInsertRowid);
  const deadline = new Date(Date.now() + 3600_000).toISOString();
  const item = agentService.create(owner, execution('deadline-model'), {
    title: 'Submit tax form',
    requirement: 'Prepare tax form',
    criteria: 'Deliver draft',
    requiresApproval: false,
    deadline,
  });
  db.prepare("UPDATE agent_runs SET state='succeeded', started_at=? WHERE task_id=?").run(new Date().toISOString(), item.id);
  db.prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(item.id);
  assert.equal(agentService.task(owner, item.id).deadline, Date.parse(deadline));

  // Exhaust daily budget before deadline fires.
  agentService.saveSettings(owner, { dailyRunLimit: 1 });
  queueDueChecks(new Date(Date.parse(deadline) + 1000));

  // Escalated to pending question interaction without creating a 2nd run.
  const detail = agentService.detail(owner, item.id);
  assert.equal(detail.runs.length, 1);
  assert.match(detail.task.question, /Deadline reached/);
  assert.ok(detail.task.questionId);
  assert.equal(detail.task.deadline, 0);

  // Empty heartbeat on a clean owner advances with last_succeeded_at and 0 runs.
  const hbOwner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-hb-owner','unused')").run().lastInsertRowid);
  const hbDue = Date.now() - 1000;
  personalAgentDb.upsertTaskTrigger({
    id: 'hb-trig-1',
    owner: hbOwner,
    taskId: null,
    kind: 'heartbeat',
    cron: '*/30 * * * *',
    timezone: 'UTC',
    nextFireAt: hbDue,
  });
  queueDueChecks(new Date());
  const hbRow = db
    .prepare('SELECT next_fire_at, last_fired_at, last_succeeded_at FROM agent_triggers WHERE id = ?')
    .get('hb-trig-1') as { next_fire_at: number; last_fired_at: number | null; last_succeeded_at: number | null };
  assert.ok(hbRow.next_fire_at > hbDue);
  assert.ok(hbRow.last_fired_at && hbRow.last_succeeded_at);
  const hbRuns = db.prepare('SELECT COUNT(*) AS c FROM agent_runs WHERE owner = ?').get(hbOwner) as { c: number };
  assert.equal(hbRuns.c, 0);
});

test('scheduler enforces priority order, global pause, daily run limit, and per-owner concurrency', async () => {
  const { personalAgentDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-gov-owner','unused')").run().lastInsertRowid);

  // Create a low-priority cron run first, then a high-priority user task second.
  const lowTask = agentService.create(owner, execution('gov-model'), {
    title: 'Low task',
    requirement: 'Check',
    criteria: 'Done',
    requiresApproval: false,
  });
  db.prepare('UPDATE agent_runs SET priority = 50 WHERE task_id = ?').run(lowTask.id);

  const highTask = agentService.create(owner, execution('gov-model'), {
    title: 'High task',
    requirement: 'Urgent',
    criteria: 'Done',
    requiresApproval: false,
  });
  // High task has priority 100 by default.
  const ordered = personalAgentDb.listEligibleRuns().filter((r) => r.owner === owner);
  assert.deepEqual(ordered.map((r) => r.task), [highTask.id, lowTask.id]);

  // Global pause blocks queued task runs.
  agentService.saveSettings(owner, { paused: true });
  assert.equal(personalAgentDb.listEligibleRuns().filter((r) => r.owner === owner && r.task).length, 0);
  assert.equal(agentService.settings(owner).paused, true);

  // Unpause with maxConcurrentRuns = 1: once one task run is active, no second task run is eligible.
  agentService.saveSettings(owner, { paused: false, maxConcurrentRuns: 1 });
  db.prepare("UPDATE agent_runs SET state = 'active', started_at = ? WHERE task_id = ?").run(new Date().toISOString(), highTask.id);
  const whileOneActive = personalAgentDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued');
  assert.equal(whileOneActive.length, 0);

  // Raise maxConcurrentRuns to 2 -> lowTask becomes eligible.
  agentService.saveSettings(owner, { maxConcurrentRuns: 2 });
  const whileTwoAllowed = personalAgentDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued');
  assert.deepEqual(whileTwoAllowed.map((r) => r.task), [lowTask.id]);

  // Set dailyRunLimit = 1 (highTask already started today) -> lowTask is blocked by budget.
  agentService.saveSettings(owner, { dailyRunLimit: 1 });
  assert.equal(personalAgentDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued').length, 0);
});

test('Personal Agent RuntimeRunInterceptor routes bound sessions through runAssistantChat and leaves ordinary sessions alone', async (t) => {
  const { providerModelsService, resolveActiveAssistantContext } = await import('@/modules/providers/index.js');
  const { createCompleteMessage } = await import('@/shared/index.js');
  const { runAssistantChat } = await import('../agent-session.js');
  const { createAssistantRuntimeInterceptor } = await import('../assistant-runtime-interceptor.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('ioc-owner','unused')").run().lastInsertRowid);
  agentService.saveSettings(owner, { provider: 'codex', model: 'ioc-model', permissionMode: 'plan' });
  const agentSessionId = agentService.ensureAgentSession(owner, '', {
    provider: 'codex',
    model: 'ioc-model',
    effort: '',
    permissionMode: 'plan',
  });
  const { directory } = db.prepare('SELECT directory FROM agent_sessions WHERE id = ?').get(agentSessionId) as { directory: string };
  const boundSessionId = 'ioc-bound-session';
  sessionsDb.createAppSession(boundSessionId, 'codex', directory);
  db.prepare('UPDATE agent_sessions SET session_id = ? WHERE id = ?').run(boundSessionId, agentSessionId);

  const ordinarySessionId = 'ioc-ordinary-session';
  sessionsDb.createAppSession(ordinarySessionId, 'codex', '/tmp/ordinary-project');

  t.mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: 'ioc-model',
    OPTIONS: [{ value: 'ioc-model', label: 'IoC Model' }],
  }));

  const seenRuns: Array<{ sessionId: string; cwd?: unknown; model?: unknown; permissionMode?: unknown; activeContext: boolean }> = [];
  const fakeProvider = {
    id: 'codex',
    runtime: {
      run: async (_command: string, options: Record<string, unknown>, writer: { send(data: unknown): void }) => {
        const sid = String(options.sessionId ?? '');
        const cwd = String(options.cwd ?? options.projectPath ?? '');
        const active = resolveActiveAssistantContext(cwd, sid);
        seenRuns.push({
          sessionId: sid,
          cwd: options.cwd,
          model: options.model,
          permissionMode: options.permissionMode,
          activeContext: Boolean(active),
        });
        writer.send(createCompleteMessage({ provider: 'codex', sessionId: sid, exitCode: 0 }));
      },
      abort: async () => true,
    },
  } as unknown as Parameters<ReturnType<typeof createAssistantRuntimeInterceptor>>[0];
  const fakeCreateRuntimeContext = () => ({
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ DEFAULT: 'ioc-model', OPTIONS: [] }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });

  const interceptor = createAssistantRuntimeInterceptor(runAssistantChat);

  // Bound assistant session is intercepted by Personal Agent and given active assistant context.
  const boundPromise = interceptor(
    fakeProvider,
    'hello assistant',
    { sessionId: boundSessionId, projectPath: '/wrong/path' },
    { userId: owner, send() {} },
    fakeCreateRuntimeContext,
  );
  assert.ok(boundPromise, 'bound assistant session should be intercepted');
  await boundPromise;
  assert.equal(seenRuns.length, 1);
  assert.equal(seenRuns[0]?.sessionId, boundSessionId);
  assert.equal(seenRuns[0]?.cwd, directory);
  assert.equal(seenRuns[0]?.model, 'ioc-model');
  assert.equal(seenRuns[0]?.permissionMode, 'plan');
  assert.equal(seenRuns[0]?.activeContext, true);

  // Ordinary session returns null so providerRuntimeService dispatches directly.
  const ordinaryPromise = interceptor(
    fakeProvider,
    'hello ordinary',
    { sessionId: ordinarySessionId, projectPath: '/tmp/ordinary-project' },
    { userId: owner, send() {} },
    fakeCreateRuntimeContext,
  );
  assert.equal(ordinaryPromise, null);
});

test('agentWorker wakes immediately on subscribeSubmissionTerminal instead of waiting for the 750ms poll interval', async (t) => {
  const { personalAgentDb, sessionControlDb } = await import('@/modules/database/index.js');
  const { providerTokenUsageService, sessionsService } = await import('@/modules/providers/index.js');
  const { createSubmissionResult } = await import('@/modules/session-control/index.js');
  const { createCompleteMessage } = await import('@/shared/index.js');
  const { agentWorker } = await import('../agent-worker.js');

  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('wake-owner','unused')").run().lastInsertRowid);
  const task = agentService.create(owner, execution('wake-model'), {
    title: 'Fast wakeup',
    requirement: 'Finish quickly',
    criteria: 'Done',
    requiresApproval: false,
  });
  const activeRun = db
    .prepare(`SELECT id, agent_session_id AS agentSessionId FROM agent_runs WHERE task_id = ?`)
    .get(task.id) as { id: string; agentSessionId: string };
  const { directory } = db.prepare('SELECT directory FROM agent_sessions WHERE id = ?').get(activeRun.agentSessionId) as { directory: string };
  const appSessionId = 'wake-session-1';
  sessionsDb.createAppSession(appSessionId, 'opencode', directory);
  db.prepare('UPDATE agent_sessions SET session_id = ? WHERE id = ?').run(appSessionId, activeRun.agentSessionId);

  const submissionId = 'wake-sub-1';
  const nowIso = new Date().toISOString();
  const submissionRow = {
    submissionId,
    sessionId: appSessionId,
    userId: owner,
    content: 'run task',
    options: {},
    state: 'running' as const,
    result: [],
    error: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  sessionControlDb.insert(submissionRow);
  db.prepare(`UPDATE agent_runs SET state = 'active', session_id = ?, submission_id = ? WHERE id = ?`)
    .run(appSessionId, submissionId, activeRun.id);

  const origListEligibleRuns = personalAgentDb.listEligibleRuns.bind(personalAgentDb);
  t.mock.method(personalAgentDb, 'listEligibleRuns', (now?: Date) =>
    origListEligibleRuns(now).filter((row) => row.owner === owner),
  );
  t.mock.method(personalAgentDb, 'hasActiveToolReportingTaskForProvider', () => false);
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  t.after(async () => {
    await agentWorker.close();
  });

  agentWorker.start();
  // Allow the initial 10ms tick to inspect the running submission and arm the 750ms fallback timer.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(personalAgentDb.getTask(owner, task.id)?.status, 'queued');

  const startedAt = Date.now();
  const tracker = createSubmissionResult(submissionRow, () => false);
  tracker.observe(createNormalizedMessage({
    id: 'wake-reply-1',
    provider: 'opencode',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    content: JSON.stringify({ outcome: 'completed', summary: 'Finished fast' }),
  }));
  tracker.observe(createCompleteMessage({ provider: 'opencode', sessionId: appSessionId, exitCode: 0 }));

  // Worker must settle well before the 750ms poll interval.
  let settled = false;
  for (let i = 0; i < 40; i++) {
    const runState = (db.prepare('SELECT state FROM agent_runs WHERE id = ?').get(activeRun.id) as { state: string }).state;
    if (runState === 'succeeded') {
      settled = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(settled, true, 'agentWorker should settle the run upon terminal submission event');
  assert.ok(elapsedMs < 350, `Expected immediate event-driven wakeup (<350ms), took ${elapsedMs}ms`);
});

test('separate task default execution persists, survives partial main updates, validates, and governs create_task', async (t) => {
  const { personalAgentDb, sessionControlDb } = await import('@/modules/database/index.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const { saveValidatedSettings } = await import('../agent-actions.js');
  const { handleAssistantMcpJsonRpc } = await import('../agent-mcp.js');

  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('task-exec-owner','unused')").run().lastInsertRowid);

  // 1. Default settings inherit main conversation execution (`taskExecution: null`).
  assert.equal(agentService.settings(owner).taskExecution, null);

  // 2. Saving a separate task default validates both main and task execution, and partial main updates preserve taskExecution.
  const validatedCalls: Array<{ provider: string; model?: string | null; effort?: string }> = [];
  t.mock.method(
    sessionControlService,
    'validateModel',
    async (provider: string, _cwd: string | undefined, model?: string | null, effort?: string) => {
      validatedCalls.push({ provider, model, effort });
      if (model === 'invalid-model') {
        throw new Error('Model is not in the provider catalog.');
      }
      if (!model) {
        return provider === 'pi' ? 'pi-default' : provider === 'codex' ? 'gpt-5.6-sol' : 'opencode-default';
      }
      return model;
    },
  );

  const saved = await saveValidatedSettings(owner, {
    requestId: 'req-task-exec-1',
    provider: 'opencode',
    model: 'opencode-main',
    effort: '',
    permissionMode: 'default',
    taskExecution: {
      provider: 'pi',
      model: 'anthropic/claude-sonnet-4',
      effort: 'high',
      permissionMode: 'bypassPermissions',
    },
  });
  assert.deepEqual(saved.taskExecution, {
    provider: 'pi',
    model: 'anthropic/claude-sonnet-4',
    effort: 'high',
    permissionMode: 'bypassPermissions',
  });
  assert.deepEqual(
    validatedCalls.map((item) => [item.provider, item.model, item.effort]),
    [
      ['opencode', 'opencode-main', ''],
      ['pi', 'anthropic/claude-sonnet-4', 'high'],
    ],
  );

  // Partial update from main chat composer (no `taskExecution` key) must preserve the configured task default.
  const afterMainUpdate = await saveValidatedSettings(owner, {
    requestId: 'req-task-exec-2',
    model: 'opencode-main-2',
  });
  assert.equal(afterMainUpdate.model, 'opencode-main-2');
  assert.deepEqual(afterMainUpdate.taskExecution, saved.taskExecution);

  // Invalid taskExecution model is rejected without mutating stored settings.
  await assert.rejects(
    saveValidatedSettings(owner, {
      requestId: 'req-task-exec-bad',
      taskExecution: {
        provider: 'pi',
        model: 'invalid-model',
        effort: '',
        permissionMode: 'default',
      },
    }),
    /not in the provider catalog/i,
  );
  assert.deepEqual(agentService.settings(owner).taskExecution, saved.taskExecution);

  // 3. `create_task` uses configured `taskExecution` by default, allows explicit per-task override, and falls back to main run once cleared.
  const mainExecution = execution('opencode-main-2');
  const mainAgentSessionId = agentService.ensureAgentSession(owner, '', mainExecution);
  const { directory } = db.prepare('SELECT directory FROM agent_sessions WHERE id = ?').get(mainAgentSessionId) as { directory: string };
  const appSessionId = 'task-exec-main-session';
  sessionsDb.createAppSession(appSessionId, 'opencode', directory);
  db.prepare('UPDATE agent_sessions SET session_id = ? WHERE id = ?').run(appSessionId, mainAgentSessionId);
  const submissionId = 'task-exec-sub-1';
  const nowIso = new Date().toISOString();
  sessionControlDb.insert({
    submissionId,
    sessionId: appSessionId,
    userId: owner,
    content: 'create tasks',
    options: {},
    state: 'running',
    result: [],
    error: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const capability = 'c'.repeat(64);
  personalAgentDb.insertRun({
    id: 'task-exec-main-run',
    owner,
    task: '',
    revision: 1,
    model: mainExecution.model,
    input: JSON.stringify({ instructions: '', profile: '', memory: '', request: 'create tasks' }),
    agentSessionId: mainAgentSessionId,
    provider: mainExecution.provider,
    effort: mainExecution.effort,
    permissionMode: mainExecution.permissionMode,
    triggerId: null,
    scheduledFor: null,
    priority: 100,
  });
  db.prepare(`UPDATE agent_runs SET state = 'active', session_id = ?, submission_id = ?, capability = ? WHERE id = ?`)
    .run(appSessionId, submissionId, capability, 'task-exec-main-run');

  const callCreateTask = async (args: Record<string, unknown>) => {
    const response = await handleAssistantMcpJsonRpc(capability, {
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_task',
        arguments: {
          requirement: 'Do background work',
          criteria: 'Deliver summary',
          requiresApproval: false,
          ...args,
        },
      },
    });
    assert.equal(response.status, 200);
    const result = response.payload?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text) as { id: string };
  };

  // 3a. No explicit override -> uses configured `taskExecution` (Pi).
  const defaultTaskRes = await callCreateTask({ title: 'Uses task default' });
  const defaultTask = agentService.task(owner, defaultTaskRes.id);
  assert.equal(defaultTask.provider, 'pi');
  assert.equal(defaultTask.model, 'anthropic/claude-sonnet-4');
  assert.equal(defaultTask.effort, 'high');
  assert.equal(defaultTask.permissionMode, 'bypassPermissions');

  // 3b. Explicit per-task override -> overrides `taskExecution` (Codex).
  const overrideTaskRes = await callCreateTask({ title: 'Explicit override', provider: 'codex', model: 'gpt-5.6-sol' });
  const overrideTask = agentService.task(owner, overrideTaskRes.id);
  assert.equal(overrideTask.provider, 'codex');
  assert.equal(overrideTask.model, 'gpt-5.6-sol');

  // 3c. Clearing `taskExecution: null` -> new tasks inherit the main turn again (OpenCode).
  const cleared = await saveValidatedSettings(owner, {
    requestId: 'req-task-exec-clear',
    taskExecution: null,
  });
  assert.equal(cleared.taskExecution, null);

  const inheritedTaskRes = await callCreateTask({ title: 'Inherits main turn' });
  const inheritedTask = agentService.task(owner, inheritedTaskRes.id);
  assert.equal(inheritedTask.provider, 'opencode');
  assert.equal(inheritedTask.model, 'opencode-main-2');
});
