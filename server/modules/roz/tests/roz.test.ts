import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';

import { closeConnection, findActiveRozContext, getConnection, initializeDatabase, rozDb, sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import { createNormalizedMessage, dispatchIdentity } from '@/shared/index.js';

import { RozError, rozStrings } from '../roz-i18n.js';
import type { RozExecution, RozRun } from '../../../../shared/roz.js';

const execution = (model: string) => ({ provider: 'opencode' as const, model, effort: '', permissionMode: 'default' });
const ROZ_RUN_COLS =
  "id, owner, coalesce(task_id,'') AS task, revision, model, input, roz_session_id AS rozSessionId, state, coalesce(session_id,'') AS session, coalesce(submission_id,'') AS submission, error, provider, permission_mode AS permissionMode, effort";
const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-agent-db-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
// Provider imports can initialize auth at module load. Bind the fixture before loading them.
const { rozService, command, pruneOldCommands } = await import('../roz.service.js');
const { reportResult, settle } = await import('../roz-results.js');
const { resumeRozRun } = await import('../roz-session.js');
const { rozInstructions } = await import('../roz-report.js');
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

test('background reports stay quiet and scannable without changing the reporting protocol', () => {
  const task = rozInstructions('task');
  const reportingRules = [
    /notify_user, ask_user and deliver_result:.*status updates.*recurring health checks.*decision requests/,
    /Start .*with one sentence.*what you did.*what you concluded/,
    /all user decisions and actions.*single numbered list \(1\.\.N\).*not.*separate lists or prose/,
    /each item.*issue.*specific change you recommend/i,
    /Summarize passing checks briefly.*without.*step-by-step log/,
    /everyday language.*not internal shorthand.*boilerplate.*jargon/,
  ];
  for (const rule of reportingRules) {
    assert.match(task, rule);
    assert.doesNotMatch(rozInstructions(''), rule);
    assert.doesNotMatch(rozInstructions('task', true), rule);
  }
  assert.match(task, /notify_user.*0–1.*1–2 sentences/);
  assert.match(task, /routine gates.*tests.*candidate freezes.*deployment checks/);
  assert.match(task, /deliver_result\.summary.*5 seconds/);
  assert.doesNotMatch(task, /first sentence[^.]*short commit/);
  assert.match(task, /2–4.*bold keywords.*limitations.*one line.*verification and deployment/);
  assert.match(task, /64-character SHA.*cleanup.*deployment IDs.*artifact/);
  assert.match(task, /read-only.*1,500–2,000.*main table.*summary/i);
  assert.match(task, /multi-section designs.*oversized tables/);
  assert.match(rozInstructions(''), /taskUpdates.recent.*without body.*get_task.*read_artifact/);
  assert.match(rozInstructions(''), /same workflow.*reply_to_task.*title.*criteria.*review/);
  assert.match(task, /task.title.*task.criteria.*task.reviewPolicy.*supersede/);
  assert.match(task, /never call native question tools \(question, AskUserQuestion, requestUserInput\)/i);
  assert.match(task, /always use ask_user\(summary, question, eventKey, artifacts\?\) for user input/i);
  for (const prompt of [rozInstructions(''), rozInstructions('task', true)]) {
    assert.doesNotMatch(prompt, /native question tools|AskUserQuestion|requestUserInput|\bask_user\b/);
  }
  assert.match(rozInstructions(''), /reply_to_task.*requiresApproval.*stage/);
  assert.match(task, /task\.approval.*purpose.*draft/);
  assert.doesNotMatch(task, /approvalDecision/);
  for (const side of [true, false]) {
    assert.match(rozInstructions('', false, side), /roz-choices[\s\S]*?labels.*80.*descriptions.*160/);
  }
  assert.match(task, /recurring automation.*task\.trackingCron.*task\.requirement.*standing authorization.*scope.*gates.*receipt/i);
  assert.match(task, /outside.*scope.*draft.*recipient.*exact content/i);
  assert.match(rozInstructions(''), /cron.*first scheduled time/i);
  assert.match(task, /automatic and manual checks.*first.*quietly/i);
  assert.doesNotMatch(task, /report it with notify_user|even if nothing changed/i);
  for (const prompt of [rozInstructions(''), rozInstructions('task', true)]) {
    assert.doesNotMatch(prompt, /standing authorization/);
  }
  assert.doesNotMatch(task, /External delivery is draft only/i);
  assert.match(task, /external delivery.*draft.*explicit.*recipient.*exact content.*scope.*receipt/i);
  assert.match(rozInstructions('task', true), /summary.*conclusion.*- \*\*keyword\*\*.*path:line.*1\).*2\)/i);
  assert.match(task, /distinct eventKey.*only for retries/);
  assert.match(task, /cumulative digest.*80–180.*entire task/);
  assert.match(task, /never create external timers.*trackingCron.*deadline fires/);
  assert.doesNotMatch(rozInstructions(''), /deliver_result.summary/);
});

test('background reports lead with the concrete outcome and distinguish this round from prior results', () => {
  const task = rozInstructions('task');
  assert.match(task, /updates.*what you did.*current status/);
  assert.match(task, /first sentence of both summary and digest.*specific change.*live.*conclusion/i);
  assert.match(task, /Never open with.*两支变更已合入.*Train 10 已部署.*主仓收尾完成/);
  assert.match(task, /commit hashes.*test counts.*未重复部署.*later.*details/);
  assert.match(task, /natural.*one point per.*sentence or bullet.*Never.*semicolons.*internal field names/i);
  assert.match(task, /follow-up.*reports and.*digest.*this round.*overall status.*earlier.*external.*pending/i);
});

test('execution instructions keep artifacts structured and readable', () => {
  const task = rozInstructions('task');
  assert.match(task, /design proposals, analysis reports.*artifacts.*complete, natural sentences/);
  assert.match(task, /user scenarios and behavior.*rules and limits.*implementation and acceptance criteria/);
  assert.match(task, /headings, lists or tables/);
  assert.match(task, /Never save space.*telegraphic shorthand or stacked phrases/);
  assert.match(task, /Do not mix user behavior with low-level parameters.*cram fields or test cases into one paragraph/);
});

test('reviewers must request a specific rewrite when readability impairs understanding', () => {
  const review = rozInstructions('task', true);
  assert.match(review, /design proposals, analysis reports and delivery summaries for readability/);
  assert.match(review, /telegraphic shorthand.*dense jargon.*poor structure.*mixing user behavior with implementation details/);
  assert.match(review, /obscures meaning, call request_changes.*what to rewrite and how/);
});

test('reviewers judge complexity against the target scenario and escalate conflicting premises', () => {
  const review = rozInstructions('task', true);
  assert.match(review, /design proposals and implementations, judge proportionality.*deployment and trust model.*effort budget/);
  assert.match(review, /Call request_changes if the work over-engineers.*hypothetical threats.*premature generality.*unnecessary abstractions.*simpler industry-standard approach/);
  assert.match(review, /block only on defects that matter in the target scenario.*do not push.*heavy frameworks, extra tables, or multi-tenant controls/);
  assert.match(review, /theoretical edge cases.*note those briefly in approve_review instead/);
  assert.match(review, /task premise.*disproportionate complexity or conflicts with the user’s real goal, call escalate_to_user.*scope trade-off/);
});

test('Side Chat links task receipts without granting Main-only operations', () => {
  const prompt = rozInstructions('', false, true);
  assert.ok(prompt.includes('Tell the user what was accepted and when it takes effect. Link tasks using [title](/roz/tasks/id) with the receipt ID.'));
  assert.match(prompt, /list_tasks.*get_task.*read_artifact/);
  assert.doesNotMatch(prompt, /select a specific source for any cross-chat lookup/);
  assert.match(prompt, /Only manage tasks from this Side Chat/);
  assert.match(prompt, /Scheduling, deletion, Follow-up creation and writing shared instructions, profile or memory are unavailable/);
  assert.doesNotMatch(prompt, /cron|runAt|delete_task|create_followup|update_profile|update_memory/);
});

test('only Main delegates long or blocking local shell commands to background tasks', () => {
  const rule = /Use create_task for long-running or potentially blocking commands instead of .*local shell/;
  assert.match(rozInstructions(''), rule);
  for (const prompt of [rozInstructions('', false, true), rozInstructions('task'), rozInstructions('task', true)]) {
    assert.doesNotMatch(prompt, rule);
  }
});

test('background readability rules leave the main prompt byte-for-byte unchanged', () => {
  // Pin the main prompt including thin-index guidance, independent of opt-in Worktree instructions.
  const main = rozInstructions('');
  assert.match(main, /worktree:true.*worktreeBranchMode:create/);
  assert.match(main, /pass sensor with cron or use manage_task action sensor \(null to detach\)/);
  assert.match(main, /Probe Now runs only the probe and wakes the model only for new events/);
  assert.match(main, /For cross-chat read-only references, require one exact delivery link/);
  assert.match(main, /cron with waitOnce:true.*default 7 days.*manage_task reschedule/);
  assert.match(rozInstructions('task'), /task.waitOnce.*timed_out.*ask_user without choices/);
  const previous = main.replace(/For a condition that only needs to happen once, .*?as executor replies\. /, '')
    .replace(/Use create_task for long-running .*?local shell\. /, '')
    .replace(/For cross-chat read-only references, .*?all prerequisites completed\. /, '')
    .replace(/When deliveryReply is true, .*?on that turn\. /, '').replace(/For an ordinary question,[\s\S]*?Never use choices for approval or commands\. /, '')
    .replace(/Only when isolation is requested .*?deadline and dependsOn are allowed\. /, '');
  assert.equal(createHash('sha256').update(previous).digest('hex'),
    '0c4971469c5a1205e454aa32f77551eaffb04afa942b44b245db32f8a7ed9854');
});

test('memory summaries use top-level single-line frontmatter or the first body line', async () => {
  const { summarizeMemoryTopic: summary } = await import('../../../../shared/roz.js');
  assert.equal(summary('---\r\ndescription: "A: B"\r\ntitle: \'发布\'\r\n---\r\nPrivate'), '发布 · A: B');
  assert.equal(summary('---\ntitle: Plain\n---'), 'Plain');
  assert.equal(summary('---\ntitle: "C# docs" # comment\ndescription: |\n  block\n---'), 'C# docs');
  assert.equal(summary('---\ntitle: ""\ndescription: details\n---'), 'details');
  assert.equal(summary('---\nmeta:\n  title: nested\n---\n\n# Body\nPrivate'), 'Body');
  assert.equal(summary('---\nother: x\n---'), '');
  assert.equal(summary('  \n  ## Heading  \nMore'), 'Heading');
  assert.equal(summary('No heading\n---\ntitle: fake\n---'), 'No heading');
  assert.equal(summary('---\ntitle: not closed'), '---');
  assert.equal(summary('  \n'), '');
  assert.equal(summary('---\ntitle: ' + '界'.repeat(118) + '\ndescription: overflow\n---'), '界'.repeat(118) + ' ·');
  assert.equal(summary('# ' + 'a'.repeat(130)), 'a'.repeat(120));
});

test('workspace memory rejects malformed rules without exposing them in fallback summaries', async () => {
  const { memoryRule, summarizeMemoryTopic } = await import('../../../../shared/roz.js');
  const header = (value: string) => `---\nroz_path: ${value}\n---\n# Body`;
  for (const value of ['/', '///', 'relative', '/inc/../other', '/a,', '/a,,/b', '/a,/b,/c,/d', '/$HOME',
    '/x/*', '/x/?', '/x/[ab]', '~user/a', '/a\nroz_mode: unknown', '/x\nroz_path: /y', '/x\nroz_mode: off\nroz_mode: required',
    'x'.repeat(512).padStart(513, '/'), '|\n  /path', '[/a]', '/a\nbroken', '/a\ntitle: "unterminated', '/a\ntitle: one\ntitle: two']) {
    assert.equal(memoryRule(header(value)).policy, 'invalid', value);
  }
  assert.equal(memoryRule('---\nroz_path: /x').policy, 'invalid');
  assert.equal(memoryRule('---\nmeta:\n  nested: value\n---\nBody').policy, undefined);
  assert.equal(memoryRule(header('~/project/, /a, /b')).policy, 'summary');
  assert.equal(memoryRule(header('/x\nroz_mode: off')).policy, 'off');
  assert.equal(memoryRule('---\nroz_mode: required\n---').policy, undefined);
  assert.equal(summarizeMemoryTopic('roz_path: /secret\n# Body'), 'Body');
});

test('workspace memory is ranked, bounded, role-aware and absent from plain indexes', async () => {
  const { rozContext } = await import('../roz-context-store.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('memory-rank','unused')").run().lastInsertRowid);
  const put = (topic: string, rule: string, mode = '', body = topic) =>
    rozContext.update(owner, 'memory', { topic, mode: 'replace', summary: 'test',
      content: `---\nroz_path: ${rule}\n${mode ? 'roz_mode: ' + mode + '\n' : ''}---\n${body}\nPrivate` });
  put('base', '/inc/', 'required');
  put('z', '/inc/claudecodeui', 'required');
  put('a', '/other, /inc/claudecodeui/', 'required');
  put('deep', '/inc/claudecodeui/src');
  put('ignored', '/inc/claudecodeui/src', 'off');
  const plain = rozContext.task(owner);
  assert.deepEqual(rozContext.read(owner), { memoryTopics: plain.memoryTopics });
  assert.deepEqual(rozContext.settings(owner).memoryTopics, plain.memoryTopics);
  assert.doesNotMatch(JSON.stringify(plain), /inc|Private|policy|priority/);
  assert.equal(rozService.settings(owner, true).memoryTopics?.[0].policy, 'required');
  const view = (cwd: string, role: 'executor' | 'reviewer' = 'executor', request = '') =>
    JSON.parse(rozContext.refreshTask(owner, { ...plain, request }, cwd, role));
  const marked = (cwd: string, role?: 'reviewer') => view(cwd, role).memoryTopics
    .filter((entry: { priority?: string }) => entry.priority)
    .map(({ topic, priority }: { topic: string; priority: string }) => [topic, priority]);
  assert.deepEqual(marked('/inc'), [['base','required']]);
  assert.deepEqual(marked('/inc/claudecodeui-old'), [['base','required']]);
  for (const cwd of ['/inc-backup', '/INC', '', '/elsewhere/claudecodeui']) assert.deepEqual(marked(cwd), []);
  const cwd = '/inc/claudecodeui/src/sub';
  assert.deepEqual(marked(cwd), [['deep','summary'], ['a','required'], ['z','summary']]);
  assert.deepEqual(marked(cwd, 'reviewer'), [['deep','summary'], ['a','summary'], ['z','summary']]);
  assert.equal(view(cwd).memoryTopics.length, 5);
  const unmarked = view('');
  const request = 'x'.repeat(1000000 - JSON.stringify(unmarked).length);
  assert.deepEqual(view(cwd, 'executor', request).memoryTopics, unmarked.memoryTopics);
  // Escaped control characters can exceed 2 KiB even after the Unicode summary cap.
  const summary = '😀'.repeat(109) + '\u0001'.repeat(21);
  for (const letter of ['b', 'c', 'd']) put(letter.repeat(64), '/budget', 'required', summary);
  const highlighted = view('/budget').memoryTopics.filter((entry: { priority?: string }) => entry.priority);
  assert.equal(highlighted.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(highlighted)) <= 2048);
  assert.equal(Array.from(highlighted[0].summary).length, 120);
});

test('main and topic reads guard externally edited files and never index credentials', async () => {
  const fs = await import('node:fs/promises');
  const { rozContext } = await import('../roz-context-store.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('memory-reader','unused')").run().lastInsertRowid);
  const dir = rozContext.settings(owner).workspacePath;
  const main = () => rozContext.read(owner, undefined, true);
  assert.deepEqual(main(), { content: '', version: null });
  await fs.unlink(path.join(dir, 'memory.md'));
  assert.deepEqual(main(), { content: '', version: null });
  assert.throws(() => rozContext.read(owner, 'absent'), /not found/);
  await fs.mkdir(path.join(dir, 'memory'));
  for (const topic of [undefined, 'work']) {
    const file = path.join(dir, topic ? 'memory/work.md' : 'memory.md');
    const read = () => rozContext.read(owner, topic, !topic);
    await writeFile(file, 'token: unsafe');
    assert.throws(read, /credential/);
    if (topic) assert.throws(() => rozContext.task(owner), /credential/);
    await writeFile(file, '界'.repeat(5462));
    assert.throws(read, /16384/);
    await fs.unlink(file);
    await fs.symlink(path.join(dir, 'profile.md'), file);
    assert.throws(read, /link/);
    await fs.unlink(file);
  }
});

test('presence reads the current main generation and only incoming owner timeline entries', async (t) => {
  const { mainPresence } = await import('../roz-events.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  db.exec('SAVEPOINT presence_fixture');
  t.after(() => db.exec('ROLLBACK TO presence_fixture; RELEASE presence_fixture'));
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('presence','unused')").run().lastInsertRowid);
  assert.deepEqual(mainPresence(owner), { sessionId: null, latestId: 0 });
  const task = rozService.create(owner, execution('fixture'), {
    title: 'Fixture', requirement: 'Check', criteria: 'Done', requiresApproval: false,
  });
  rozDb.insertMessage(owner, '', 'user', 'my request');
  rozDb.insertMessage(owner, task.id, 'assistant', 'private task session');
  assert.deepEqual(mainPresence(owner), { sessionId: null, latestId: 0 });
  for (const model of ['first', 'second']) {
    const session = 'presence-' + model;
    const binding = rozService.ensureRozSession(owner, '', execution(model));
    sessionsDb.createAppSession(session, 'opencode', root);
    rozDb.attachRuntimeSession(binding, session);
    const latestId = rozDb.insertMessage(owner, '', 'assistant', 'reply');
    assert.deepEqual(mainPresence(owner), { sessionId: session, latestId });
  }
  const run = rozService.detail(owner, task.id).runs[0];
  const latestId = rozDb.insertTaskEventMessage({ ...run, owner, task: task.id } as RozRun, 'delivery', 'Report', Date.now());
  rozDb.insertMessage(1, '', 'assistant', 'other owner');
  assert.deepEqual(mainPresence(owner), { sessionId: 'presence-second', latestId });
});

test('archive pages include only earlier main turns, never the native session, another owner or task internals', async () => {
  const { archivedMainTurns } = await import('../roz-events.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('archive','unused')").run().lastInsertRowid);
  const bind = (model: string, provider: 'opencode' | 'pi') => {
    const binding = rozService.ensureRozSession(owner, '', { ...execution(model), provider });
    const session = 'archive-' + model;
    sessionsDb.createAppSession(session, provider, root);
    rozDb.attachRuntimeSession(binding, session);
    return { binding, session };
  };
  const turn = (binding: string, body: string) => {
    const revision = rozDb.insertMessage(owner, '', 'user', body);
    db.prepare("INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,model,input) VALUES(?,?,'main',?,?,'fixture','{}')")
      .run('archive-run-' + revision, owner, revision, binding);
    rozDb.insertMessage(owner, '', 'assistant', 'reply-' + revision);
    return revision;
  };
  const old = bind('old', 'opencode');
  const first = turn(old.binding, '**synthetic feedback**');
  const second = turn(old.binding, '提交');
  const task = rozService.create(owner, execution('fixture'), { title: 'fixture', requirement: 'private task input', criteria: 'fixture result', requiresApproval: false });
  rozDb.insertMessage(owner, task.id, 'assistant', 'private task reply');
  const taskBinding = rozDb.findLatestRozSession(owner, task.id)!;
  sessionsDb.createAppSession('archive-task-session', 'opencode', root);
  rozDb.attachRuntimeSession(taskBinding.id, 'archive-task-session');
  rozDb.insertMessage(1, '', 'user', 'foreign');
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
  rozDb.insertMessage(owner, '', 'assistant', 'late old result', '', 'archive-run-' + second);
  assert.equal(newest().turns.at(-1)?.body, 'late old result');
  assert.throws(() => archivedMainTurns(1, current.session, 9999, 2), RozError);
  assert.throws(() => archivedMainTurns(owner, 'unknown', 9999, 2), RozError);
  assert.throws(() => archivedMainTurns(owner, 'archive-task-session', 9999, 2), RozError);
});

test('system messages use the owner’s current language and fall back for unknown preferences', (t) => {
  t.after(() => userPreferencesDb.savePreferences(1, { userLanguage: undefined }));
  userPreferencesDb.savePreferences(1, { userLanguage: 'zh-TW' });
  assert.equal(rozStrings(1).title, 'Roz');
  const error = new RozError('invalidField', 400, { name: 'memory', max: 16000 });
  assert.match(error.messageFor(1), /記憶.*16000/);
  assert.match(error.messageFor(2), /Saved memories.*16000/);
  userPreferencesDb.savePreferences(1, { userLanguage: 'unknown' });
  assert.equal(rozStrings(1).title, 'Roz');
});

test('pruneOldCommands retains only the newest command receipts per owner', () => {
  for (let i = 0; i < 5; i++) {
    command(1, `prune-test-${i}`, { i }, () => ({ ok: i }));
  }
  pruneOldCommands(2);
  const rows = getConnection()
    .prepare("SELECT token FROM idempotency_receipts WHERE user_id=1 AND scope='roz.command' AND token LIKE 'prune-test-%' ORDER BY rowid")
    .all() as { token: string }[];
  assert.deepEqual(rows.map(row => row.token), ['prune-test-3', 'prune-test-4']);
});

test('replay returns one task and only the owner can read or revise it', () => {
  const args = { title: 'Draft', requirement: 'Write', criteria: 'Deliver text', requiresApproval: true };
  const create = () => command(1, 'create', args, () => rozService.create(1, execution('model-a'), args));
  const first = create();
  assert.deepEqual(create(), first);
  assert.throws(
    () => command(1, 'create', { ...args, title: 'Conflict' }, () => null),
    /different arguments/,
  );
  assert.throws(() => rozService.detail(2, first.id), /not found/);
  const reply = { revision: first.revision, body: 'Keep it short' };
  command(1, 'reply', reply, () => rozService.reply(1, first.id, reply));
  assert.throws(
    () => command(1, 'other-device', reply, () => rozService.reply(1, first.id, reply)),
    /Task changed/,
  );
  assert.equal(rozService.detail(1, first.id).runs.length, 2);
  const bindings = getConnection()
    .prepare('SELECT DISTINCT roz_session_id FROM roz_runs WHERE task_id=?')
    .all(first.id);
  assert.equal(bindings.length, 1);
  const task = rozService.task(1, first.id);
  rozService.change(1, first.id, { action: 'model', model: 'model-b', revision: task.revision });
  rozService.reply(1, first.id, { revision: task.revision + 1, body: 'Next model' });
  assert.equal(
    getConnection().prepare('SELECT DISTINCT roz_session_id FROM roz_runs WHERE task_id=?').all(first.id).length,
    2,
  );
});
test('ordinary session probes return JSON null without changing strict task lookup', async () => {
  const { default: express } = await import('express');
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { user: { id: 1 } }); next(); });
  app.use(rozRouter());
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/sessions/ordinary/task`;
    const probe = await fetch(url + '?optional=1');
    assert.equal(probe.status, 200);
    assert.equal(await probe.json(), null);
    assert.equal((await fetch(url)).status, 404);
  } finally {
    server.close();
  }
});

test('execution links use the last run with a session and isolate owner and event associations', async () => {
  const { taskEvents } = await import('../roz-events.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const task = rozService.create(1, execution('model-a'), {
    title: 'Trace', requirement: 'Inspect', criteria: 'Done', requiresApproval: false,
  });
  const run = rozService.detail(1, task.id).runs[0];
  const session = 'synthetic-trace-session';
  sessionsDb.createAppSession(session, 'opencode', root);
  rozDb.setRunSession(run.id, session);
  const eventId = rozDb.insertTaskEventMessage({ ...run, owner: 1, task: task.id } as RozRun, 'progress', 'Started', Date.now());
  rozService.reply(1, task.id, { revision: task.revision, body: 'Follow up' });
  assert.equal(rozService.task(1, task.id).latestSessionId, session);
  assert.equal(rozService.list(1).find(t => t.id === task.id)?.latestSessionId, session);
  assert.equal(taskEvents(1, eventId - 1)[0].sessionId, session);
  const context = rozService.taskSession(1, session);
  assert.equal(context.runNumber, 1);
  assert.equal(context.conversationEvent, eventId);
  assert.equal(context.taskTitle, task.title);
  const next = rozService.detail(1, task.id).runs[0];
  rozDb.setRunSession(next.id, session);
  assert.equal(rozService.taskSession(1, session).runId, next.id);
  assert.equal(rozService.taskSession(1, session).runNumber, 2);
  assert.equal(rozService.taskSession(1, session, true)?.runId, next.id);
  assert.equal(rozService.taskSession(2, session, true), null);
  assert.throws(() => rozService.taskSession(2, session), /not found/);
  assert.throws(() => rozService.taskSession(1, 'ordinary'), /not found/);
});

test('stopping a queued task cancels its turns and prohibits later replies', async () => {
  const task = rozService.create(1, execution('a'), {
    title: 'Stop',
    requirement: 'Text',
    criteria: 'Done',
    requiresApproval: false,
  });
  rozService.change(1, task.id, { action: 'stop', revision: 1 });
  const result = rozService.detail(1, task.id);
  assert.equal(result.task.status, 'stopped');
  assert.equal(result.runs[0].state, 'cancelled');
  const { rozDigestService } = await import('../roz-digest.service.js');
  assert.ok(rozService.list(1, { status:'stopped' }).some(t=>t.id===task.id));
  assert.ok(!rozDigestService.list(1, { kind:'task', query:'Stop' }).items.some(t=>t.refId===task.id));
  assert.throws(() => rozService.reply(1, task.id, { revision: 2, body: 'again' }), /closed/);
});

test('an in-flight supplement survives duplicate reconciliation and provider handoff', () => {
  const task = rozService.create(1, execution('A'), {
    title: 'Revisions',
    requirement: 'Deliver a label',
    criteria: 'Text',
    requiresApproval: true,
  });
  const active = getConnection()
    .prepare(`UPDATE roz_runs SET state='active', started_at=CURRENT_TIMESTAMP WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`)
    .get(task.id) as RozRun;
  const changed = rozService.change(1, task.id, { action: 'model', revision: 1, model: 'B' });
  rozService.reply(1, task.id, { revision: changed.revision, body: 'Include the updated location' });
  assert.equal(rozService.detail(1, task.id).task.displayStatus, 'running');
  reportResult(active, 'draft-1', {
    outcome: 'completed',
    nextSteps: ['Continue'],
    summary: 'Draft ready',
    artifacts: [{ title: 'Draft', body: 'Original draft' }],
  });
  settle(active, 'succeeded', '');
  settle(active, 'succeeded', '');
  const saved = rozService.detail(1, task.id);
  assert.equal(saved.artifacts.length, 1);
  assert.equal(saved.runs.length, 2);
  assert.equal(saved.task.status, 'queued');
  // A superseded deliver_result must not invent an approval prompt for the queued revision.
  assert.equal(saved.task.displayStatus, 'queued');
  assert.equal(saved.task.questionId, '');
  const next = getConnection()
    .prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? AND state='queued' RETURNING ${ROZ_RUN_COLS}`)
    .get(task.id) as RozRun;
  assert.equal(next.model, 'B');
  assert.equal(JSON.parse(next.input).task.approval, 1);
  reportResult(next, 'draft-2', { outcome: 'completed', summary: 'Updated draft', nextSteps: ['Continue'], artifacts: [] });
  settle(next, 'succeeded', '');
  const updated = rozService.detail(1, task.id);
  assert.equal(updated.task.displayStatus, 'waiting');
  assert.equal(updated.task.question, rozStrings(1).reviewDraft);
  assert.equal(getConnection().prepare('SELECT count(next_steps_json) FROM roz_timeline_entries WHERE subject_task_id=?').pluck().get(task.id), 0);
});

test('a late foreground result honors end, while unverified cancellation stays interrupted', () => {
  for (const [state, expected] of [
    ['succeeded', 'completed'],
    ['interrupted', 'interrupted'],
  ] as const) {
    const task = rozService.create(1, execution('A'), {
      title: 'End',
      requirement: 'Write',
      criteria: 'Draft',
      requiresApproval: false,
    });
    const run = getConnection()
      .prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`)
      .get(task.id) as RozRun;
    rozService.change(1, task.id, { action: 'end', revision: 1 });
    assert.equal(rozService.detail(1, task.id).runs[0].endRequested, true);
    const endRow = getConnection()
      .prepare('SELECT end_requested, error FROM roz_runs WHERE id = ?')
      .get(run.id) as { end_requested: number; error: string };
    assert.deepEqual(endRow, { end_requested: 1, error: '' });
    settle(run, state, 'Stopped');
    const result = rozService.detail(1, task.id);
    assert.equal(result.task.status, expected);
    assert.equal(result.artifacts.length, 0);
  }
});

test('settings save validates and persists preselected auxiliary execution while ordinary summaries are disabled', async (t) => {
  const { saveValidatedSettings } = await import('../roz-actions.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('digest-preset','unused')").run().lastInsertRowid);
  const validate = t.mock.method(sessionControlService, 'validateModel', async (_p: string, _cwd: unknown, model: string) => model);
  const auxiliary = { provider: 'pi', model: 'fixture/light', effort: 'medium' };
  await saveValidatedSettings(owner, { ...execution('main/model'), auxiliary, requestId: 'preselect' });
  const persisted = rozService.settings(owner);
  assert.equal(validate.mock.callCount(), 2);
  assert.equal(persisted.digest?.enabled, false);
  assert.deepEqual(persisted.auxiliary, auxiliary);
});

test('Roz name is owner-scoped, bounded after trim and reused for creation, retries and notifications', async (t) => {
  const { rozDb } = await import('@/modules/database/index.js');
  const { buildNotificationPayload, registerRozNotificationTitleResolver } = await import('@/modules/notifications/index.js');
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const { connectedClients } = await import('@/modules/websocket/index.js');
  const { saveValidatedSettings } = await import('../roz-actions.js');
  const { ensureRuntimeSession, rozNotificationTitle } = await import('../roz-session.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('name-owner','unused')").run().lastInsertRowid);
  userPreferencesDb.savePreferences(owner, { userLanguage: 'zh-CN' });
  rozDb.saveSettingsJson(owner, '{}'); // Existing record without a name.
  assert.equal(rozService.settings(owner).name, '');
  assert.equal(rozService.displayName(owner), 'Roz');
  const events: string[] = [];
  const client = { userId: owner, readyState: 1, send: (frame: string) => events.push(frame) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  assert.equal((await saveValidatedSettings(owner, { name: '  小维  ', requestId: 'rename' })).name, '小维');
  assert.deepEqual(events.map(frame => JSON.parse(frame)), [{ kind: 'roz_settings_changed', executionChanged: false }]);
  for (const invalid of [null, 42, '名'.repeat(41)]) {
    await assert.rejects(saveValidatedSettings(owner, { name: invalid, requestId: 'invalid' }), RozError);
  }
  assert.equal(rozService.settings(owner).name, '小维');
  assert.equal(events.length, 1);

  t.mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: 'fixture', OPTIONS: [{ value: 'fixture', label: 'Fixture' }],
  }));
  const binding = rozService.ensureRozSession(owner, '', execution('fixture'));
  const sessionId = await ensureRuntimeSession(owner, binding);
  assert.equal(sessionsDb.getSessionName(sessionId, 'opencode'), '小维');
  registerRozNotificationTitleResolver(rozNotificationTitle);
  const notification = () => buildNotificationPayload({ provider: 'opencode', sessionId, code: 'run.stopped' }, owner);
  const nextName = '🤖'.repeat(40);
  assert.equal(rozService.saveSettings(owner, { name: ' ' + nextName + ' ' }).name, nextName);
  assert.equal(notification().title, nextName);
  // Simulate allocation retry: the creation receipt must still match the original request.
  db.prepare('UPDATE roz_sessions SET session_id=NULL WHERE id=?').run(binding);
  assert.equal(await ensureRuntimeSession(owner, binding), sessionId);
  assert.equal(rozService.saveSettings(owner, { name: '   ' }).name, '');
  assert.equal(notification().title, 'Roz');
  sessionsDb.updateSessionCustomName(sessionId, 'Manual');
  assert.equal(notification().title, 'Manual');
  assert.equal(rozNotificationTitle(1, sessionId, 'opencode'), null);
});

test('opening a bound chat reuses its session and native sends use an owner-scoped MCP capability', async () => {
  const { openRozSession, runRozChat } = await import('../roz-session.js');
  const { sessionControlDb, sessionsDb } = await import(
    '@/modules/database/index.js'
  );
  const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
  const files = rozService.saveSettings(1, { model: 'test-chat-model', profile: 'test profile', memory: 'main only' });
  assert.equal(files.workspacePath, path.join(await (await import('node:fs/promises')).realpath(root), 'roz-data'));
  const { rozContext } = await import('../roz-context-store.js');
  rozContext.update(1, 'memory', { topic: 'project', mode: 'replace', summary: 'test', content: '\nTitle\nNot injected' });
  const id = rozService.ensureRozSession(1, '', execution('test-chat-model'));
  const db = getConnection();
  const { directory } = db.prepare('SELECT directory FROM roz_sessions WHERE id=?').get(id) as {
    directory: string;
  };
  const sessionId = 'bound-native-chat';
  sessionsDb.createAppSession(sessionId, 'opencode', directory);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(sessionId, id);
  assert.deepEqual(await openRozSession(1), { sessionId, execution: execution('test-chat-model'), initialTitle: undefined });
  assert.throws(() => rozService.saveSettings(1, { provider: 'opencode', permissionMode: 'auto' }), RozError);
  const generation = () => db.prepare("SELECT count(*) AS count FROM roz_sessions WHERE owner=1 AND task_id IS NULL").get();
  const beforeRename = generation();
  rozService.saveSettings(1, { name: '小维' });
  assert.equal((await openRozSession(1)).sessionId, sessionId);
  assert.deepEqual(generation(), beforeRename);
  rozService.saveSettings(1, { permissionMode: 'plan' });
  assert.equal((await openRozSession(1)).sessionId, sessionId);
  assert.equal(sessionsDb.getPermissionMode(sessionId), 'plan');
  assert.equal(sessionsDb.canAccessSession(sessionId, 2), false);
  const writer = { userId: 1, send() {} };
  await assert.rejects(runRozChat(sessionId, 2, 'private', writer, async () => {}));
  await writeFile(path.join(files.workspacePath!, 'profile.md'), 'edited outside');
  await runRozChat(sessionId, 1, 'Hello', writer, async (output, selection) => {
    assert.equal(selection.permissionMode, 'plan');
    const context = resolveActiveRozContext(directory, sessionId);
    assert.equal(JSON.parse(context!.context!).profile, 'edited outside');
    assert.equal(JSON.parse(context!.context!).memory, 'main only');
    assert.equal(JSON.parse(context!.context!).memoryTopics[0].summary, 'Title');
    assert.ok(!context!.context!.includes('Not injected'));
    assert.equal(JSON.parse(context!.context!).rozName, '小维');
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
    .prepare('SELECT submission_id AS submission, tokens_used, cost_usd FROM roz_runs WHERE session_id=?')
    .get(sessionId) as {
    submission: string;
    tokens_used: number | null;
    cost_usd: number | null;
  };
  assert.equal(sessionControlDb.get(row.submission, 1)?.state, 'succeeded');
  assert.equal(row.tokens_used, 420);
  assert.equal(row.cost_usd, 0.012);
  assert.throws(() => resolveActiveRozContext(directory, sessionId));
});

test('task overrides check exact model IDs and native effort options, not just the generic provider levels', async t => {
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const { executeTaskCommand } = await import('../roz-actions.js');
  const shared = 'openai/gpt-6.3-astra';
  const option = (value: string, ...levels: string[]) => ({
    value, label: value, ...(levels.length && { effort: { values: levels.map(value => ({ value })) } }),
  });
  t.mock.method(providerModelsService, 'getProviderModels', async (provider: string) => {
    if (provider === 'antigravity') return { DEFAULT: 'neon', OPTIONS: [option('neon', 'high')] };
    if (provider === 'codex') return { DEFAULT: 'gpt-6.3-astra', OPTIONS: [option('gpt-6.3-astra', 'low')] };
    return { DEFAULT: 'plain', OPTIONS: [option(shared, 'high', 'deep'), option('plain'), option('small', 'low', 'high')] };
  });
  const change = async (override: Record<string, unknown>, effort = 'high') => {
    const task = rozService.create(1, { provider: 'pi', model: shared, effort, permissionMode: 'auto' },
      { title: 'Change', requirement: 'Work', criteria: 'Done', requiresApproval: false });
    const updated = await executeTaskCommand(1, task.id, { requestId: task.id, action: 'execution', revision: 1, ...override });
    return [updated.model, updated.effort, updated.permissionMode];
  };
  assert.deepEqual(await change({ provider: 'opencode' }), [shared, 'high', 'default']);
  assert.deepEqual(await change({ provider: 'opencode' }, 'deep'), [shared, 'deep', 'default']);
  assert.deepEqual(await change({ provider: 'codex' }), ['', '', 'auto']);
  assert.deepEqual(await change({ provider: 'antigravity' }), ['', 'high', 'auto']);
  assert.deepEqual(await change({ model: 'small' }), ['small', 'high', 'auto']);
  assert.deepEqual(await change({ model: 'plain' }), ['plain', '', 'auto']);
  assert.deepEqual(await change({ provider: 'opencode', model: 'small', effort: 'low' }), ['small', 'low', 'default']);
  assert.deepEqual(await change({ provider: 'opencode', effort: '' }), [shared, '', 'default']);
  assert.deepEqual(await change({ provider: 'opencode', model: '' }), ['', '', 'default']);
  await assert.rejects(change({ provider: 'opencode', permissionMode: 'auto' }), { statusCode: 400 });
  await assert.rejects(change({ provider: 'opencode', model: 'missing' }), { code: 'INVALID_MODEL' });
  await assert.rejects(change({ model: 'plain', effort: 'high' }), { code: 'INVALID_EFFORT' });
});

test('unverified inherited fields clear without erasing explicit choices; settings reset model but retain compatible permission on switch', async t => {
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const { resolveTaskExecution } = await import('../roz-actions.js');
  const { parseExecution } = await import('../roz.service.js');
  const previous = { provider: 'pi' as const, model: 'openai/gpt-6.3-astra', effort: 'high', permissionMode: 'plan' };
  const reset = { provider: 'antigravity', model: '', effort: '', permissionMode: 'plan' };
  assert.equal(parseExecution({ provider: 'antigravity', permissionMode: 'default' }, previous).permissionMode, 'default');
  assert.throws(() => parseExecution({ provider: 'antigravity', permissionMode: null }, previous), RozError);
  assert.deepEqual(parseExecution({ provider: 'antigravity' }, previous), reset);
  const probe = t.mock.method(providerModelsService, 'getProviderModels', async () => {
    throw new Error('offline');
  });
  assert.deepEqual(await resolveTaskExecution({ provider: 'antigravity', model: 'neon' }, previous, root),
    { ...reset, model: 'neon' });
  assert.deepEqual(await resolveTaskExecution({ provider: 'antigravity', effort: 'low' }, previous, root),
    { ...reset, effort: 'low' });
  probe.mock.mockImplementation(async () => ({
    DEFAULT: 'acp-default', OPTIONS: [{ value: 'acp-default', label: 'CLI default', isCliDefault: true }],
  }));
  // Antigravity's generic matrix includes high, but the CLI default does not advertise it.
  assert.deepEqual(await resolveTaskExecution({ provider: 'antigravity' }, previous, root), reset);
  probe.mock.resetCalls();
  assert.deepEqual(await resolveTaskExecution({ provider: 'antigravity', model: '', effort: '' }, previous, root), reset);
  assert.equal(probe.mock.callCount(), 0);
});

test('a stalled catalog cannot hold a task override open or trigger a second validation probe', async t => {
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const { executeTaskCommand } = await import('../roz-actions.js');
  const task = rozService.create(1, { ...execution('shared'), effort: 'high' },
    { title: 'Timeout', requirement: 'Work', criteria: 'Done', requiresApproval: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const probe = t.mock.method(providerModelsService, 'getProviderModels', () => new Promise(() => {}));
  const pending = executeTaskCommand(1, task.id, { requestId: task.id, action: 'execution', revision: 1, provider: 'pi' });
  t.mock.timers.tick(5000);
  const updated = await pending;
  assert.deepEqual([updated.model, updated.effort], ['', '']);
  assert.equal(probe.mock.callCount(), 1);
});

test('executor switches preserve earlier run settings while effort changes resume the task binding', () => {
  const initial = { provider: 'codex' as const, model: 'shared-name', effort: 'high', permissionMode: 'plan' };
  const task = rozService.create(1, initial, {
    title: 'Independent execution',
    requirement: 'Draft',
    criteria: 'Text',
    requiresApproval: true,
  });
  rozService.saveSettings(1, { provider: 'opencode', model: 'another-model' });
  assert.equal(rozService.task(1, task.id).provider, 'codex');
  const change = (revision: number, input: Partial<RozExecution>) =>
    rozService.change(1, task.id, { revision, action: 'execution', ...input });
  const low = change(task.revision, { effort: 'low', permissionMode: 'bypassPermissions' });
  rozService.reply(1, task.id, { revision: low.revision, body: 'Second draft' });
  const switched = change(low.revision + 1, { provider: 'opencode', model: initial.model, effort: '' });
  rozService.reply(1, task.id, { revision: switched.revision, body: 'Third draft' });
  const runs = getConnection()
    .prepare('SELECT provider,model,effort,permission_mode AS permissionMode,roz_session_id AS binding FROM roz_runs WHERE task_id=? ORDER BY seq')
    .all(task.id) as (RozExecution & { binding: string })[];
  assert.deepEqual(
    runs.map(({ provider, model, effort }) => [provider, model, effort]),
    [
      ['codex', 'shared-name', 'high'],
      ['codex', 'shared-name', 'low'],
      ['opencode', 'shared-name', ''],
    ],
  );
  assert.deepEqual(runs.map(run => run.permissionMode), ['plan', 'bypassPermissions', 'bypassPermissions']);
  assert.equal(runs[0].binding, runs[1].binding);
  assert.notEqual(runs[1].binding, runs[2].binding);
});

test('file authority, migration, rolling backups, credential and link guards, settings and topic conflicts', async t => {
  const fs = await import('node:fs/promises');
  const { default: express } = await import('express');
  const { rozRouter } = await import('../roz.routes.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('file-owner','unused')").run().lastInsertRowid);
  const legacy = JSON.stringify({ profile: 'original', instructions: 'rules' });
  rozDb.saveSettingsJson(owner, legacy);
  const dir = path.join(root, 'fixture-context');
  const meta = path.join(dir, '.cloudcli-roz');
  await fs.mkdir(meta, {recursive: true});
  const row = rozDb.ensureWorkspace(owner, 'unused');
  await writeFile(path.join(meta, 'identity'), row.identity);
  await writeFile(path.join(meta, 'memory.md'), 'old notes');
  await writeFile(path.join(dir, 'instructions.md'), '');
  getConnection().prepare('UPDATE roz_profiles SET directory=? WHERE owner=?').run(dir, owner);
  const app = express();
  app.use(express.json(), (req, _res, next) => { Object.assign(req, { user: { id: owner } }); next(); });
  app.use(rozRouter());
  app.use((error: { statusCode: number; code: string }, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
    res.status(error.statusCode || 500).json({ code: error.code });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const request = (route = '/settings', body?: object, method = body ? 'PUT' : 'GET') =>
    fetch('http://127.0.0.1:' + address.port + route, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const first = await (await request()).json() as ReturnType<typeof rozService.settings>;
  assert.equal(first.profile, 'original');
  assert.equal(first.instructions, '');
  assert.equal(first.memory, 'old notes');
  assert.match(first.contextVersion!, /^[a-f0-9]{64}$/);
  const profile = path.join(dir, 'profile.md');
  await writeFile(profile, 'external');
  const conflict = await request('/settings', { contextVersion: first.contextVersion, profile: 'stale' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { code: string }).code, 'CONTEXT_CONFLICT');
  const latest = rozService.settings(owner);
  assert.equal(latest.profile, 'external');
  assert.equal((await request('/settings', { contextVersion: latest.contextVersion, memory: 'new' })).status, 200);
  assert.equal((await request('/settings', { profile: 'key', memory: 'password: bad' })).status, 400);
  assert.equal(await fs.readFile(profile, 'utf8'), 'external');
  assert.equal(JSON.parse(rozDb.getSettingsJson(owner)!).profile, 'original');
  assert.throws(() => rozService.saveSettings(owner, { profile: '界'.repeat(2800) }));
  const topic = '/memory/topic';
  assert.equal((await request(topic, { content: 'Hello' })).status, 200);
  const note = await (await request(topic)).json() as { version: string; content: string };
  assert.equal(note.content, 'Hello');
  const content = '---\nroz_path: ~/work, /opt/example\nroz_mode: required\n---\nchanged';
  assert.equal((await request(topic, { content, version: note.version })).status, 200);
  assert.equal((await request(topic, { content: 'stale', version: note.version })).status, 409);
  assert.equal((await request(topic, { content: content.replace('~/work', '../bad') })).status, 400);
  assert.equal((await request(topic)).status, 200);
  const settings = await (await request()).json() as ReturnType<typeof rozService.settings>;
  assert.deepEqual(settings.memoryTopics, [{ topic: 'topic', filename: 'topic.md', summary: 'changed', policy: 'required' }]);
  assert.deepEqual(rozService.settings(owner).memoryTopics, [{ topic: 'topic', filename: 'topic.md', summary: 'changed' }]);
  assert.equal((await request(topic, { version: note.version }, 'DELETE')).status, 409);
  assert.equal((await request(topic, {}, 'DELETE')).status, 200);
  for (let i = 0; i < 23; i++) rozService.saveSettings(owner, { profile: String(i) });
  const history = path.join(meta, 'history');
  const names = (await fs.readdir(history)).sort();
  assert.equal(names.length, 20);
  assert.equal(JSON.parse(await fs.readFile(path.join(history, names.at(-1)!), 'utf8')).content, '21');
  assert.equal((await fs.stat(profile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(history)).mode & 0o777, 0o700);
  await fs.rename(history, history + '-old');
  await fs.symlink(root, history);
  assert.throws(() => rozService.saveSettings(owner, { memory: 'unsafe' }));
  assert.equal(rozService.settings(owner).memory, 'new');
  await fs.unlink(history);
  await fs.rename(history + '-old', history);
  const linked = path.join(dir, 'memory', 'linked.md');
  await fs.symlink(profile, linked);
  assert.equal((await request('/memory/linked', { content: 'unsafe' })).status, 400);
  assert.equal((await request('/memory/linked')).status, 400);
  assert.equal(await fs.readFile(profile, 'utf8'), '22');
  await fs.unlink(linked);
  await fs.unlink(profile);
  assert.equal(rozService.settings(owner).profile, '');
  await fs.rm(path.join(dir, 'memory'), { recursive: true });
  await fs.symlink(root, path.join(dir, 'memory'));
  assert.notEqual((await request(topic, { content: 'escaped' })).status, 200);
  await assert.rejects(fs.stat(path.join(root, 'topic.md')));
  await fs.unlink(path.join(dir, 'memory'));
  await fs.rm(profile, {force:true});
  await fs.symlink(path.join(dir, 'instructions.md'), profile);
  assert.throws(() => rozService.saveSettings(owner, { profile: 'forbidden' }));
  assert.equal(await fs.readFile(path.join(dir, 'instructions.md'), 'utf8'), '');
});

test('workspace migration drains runs, preserves conflicts and task files, and snapshots subsequent changes', async t => {
  const fs = await import('node:fs/promises');
  const { rozWorkspace } = await import('../roz-workspace.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('workspace-owner','unused')").run().lastInsertRowid);
  const destination = await fs.realpath(await mkdtemp(path.join(tmpdir(),'roz-destination-')));
  t.after(() => rm(destination,{recursive:true,force:true}));
  const initial = execution('native-model');
  const main = rozService.ensureRozSession(owner,'',initial);
  const { directory } = db.prepare('SELECT directory FROM roz_sessions WHERE id=?').get(main) as {directory:string};
  sessionsDb.createAppSession('workspace-move-main','opencode',directory);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run('workspace-move-main',main);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'notes.md'),'old notes');
  await fs.writeFile(path.join(destination,'notes.md'),'keep mine');
  const run = 'workspace-move-active-run';
  db.prepare(
    "INSERT INTO roz_runs(id,seq,owner,kind,task_id,revision,model,input,roz_session_id,state,provider,effort,permission_mode) VALUES (?,(SELECT COALESCE(MAX(seq),0)+1 FROM roz_runs),?,'main',NULL,1,?,'{}',?,'active',?,?,?)",
  ).run(run, owner, initial.model, main, initial.provider, initial.effort, initial.permissionMode);
  const job = rozService.create(owner,initial,{title:'Inherited',requirement:'Draft',criteria:'Text',requiresApproval:false});
  const external = rozService.create(owner,initial,{title:'External',requirement:'Draft',criteria:'Text',requiresApproval:false,cwd:root});
  assert.deepEqual((await rozWorkspace.preview(owner,destination)).conflicts,['notes.md']);
  await assert.rejects(rozWorkspace.request(owner,destination,''));
  await rozWorkspace.request(owner,destination,'',{'notes.md':'copied.md'});
  rozWorkspace.tick();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(rozWorkspace.status(owner).directory,'');
  assert.equal(rozWorkspace.status(owner).target,destination);
  db.prepare("UPDATE roz_runs SET state='succeeded' WHERE id=?").run(run);
  async function flush() {
    for (let i=0; i<200; i++) {
      rozWorkspace.tick();
      await new Promise(resolve=>setTimeout(resolve,10));
      const state=rozWorkspace.status(owner);
      assert.equal(state.error,'');
      if (state.directory && !state.target && state.saved===state.revision) return;
    }
    assert.fail('workspace did not finish syncing');
  }
  await flush();
  assert.ok(!(await fs.readdir(destination)).some(name => name.startsWith('.roz-init-')));
  // The native session indexer may rediscover the transcript's original project after a resume.
  db.prepare('UPDATE sessions SET project_path=? WHERE session_id=?').run(directory,'workspace-move-main');
  assert.equal(sessionsDb.getSessionById('workspace-move-main')?.project_path,destination);
  const read = (name:string) => fs.readFile(path.join(destination,name),'utf8');
  assert.equal(await read('notes.md'),'keep mine');
  assert.equal(await read('copied.md'),'old notes');
  assert.equal(await fs.readFile(path.join(directory,'notes.md'),'utf8'),'old notes');
  const bindingPath = (task:string) => (db.prepare('SELECT b.cwd FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id WHERE r.task_id=?').get(task) as {cwd:string}).cwd;
  assert.equal(bindingPath(job.id),destination);
  assert.equal(bindingPath(external.id),root);
  rozService.saveSettings(owner,{profile:'hello'});
  assert.equal(await read('profile.md'),'hello');
  await fs.mkdir(path.join(destination, 'memory'), { recursive: true });
  await fs.writeFile(path.join(destination, 'memory/work.md'), 'Topic');
  await fs.writeFile(path.join(destination,'.cloudcli-roz/consolidation.json'),'{"cursor":1}',{mode:0o600});
  await fs.writeFile(path.join(destination,'.cloudcli-roz/main-digests.json'),'{"lastEntryId":1}',{mode:0o600});
  const backups = await fs.readdir(path.join(destination, '.cloudcli-roz/history'));
  assert.ok(backups.length);
  await assert.rejects(read('.cloudcli-roz/assistant.json'));
  const syncTriggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'agent_sync_%'").all();
  assert.deepEqual(syncTriggers, []);
  await assert.rejects(rozWorkspace.preview(owner,path.join(destination,'child')),RozError);
  const second = await fs.realpath(await mkdtemp(path.join(tmpdir(),'roz-next-')));
  t.after(() => rm(second,{recursive:true,force:true}));
  await fs.symlink(root, path.join(second, 'memory'));
  await assert.rejects(rozWorkspace.request(owner,second,destination));
  await fs.unlink(path.join(second, 'memory'));
  await fs.symlink(root, path.join(destination, 'memory', 'bad.md'));
  await assert.rejects(rozWorkspace.preview(owner, second));
  await fs.unlink(path.join(destination, 'memory', 'bad.md'));
  await assert.rejects(rozWorkspace.preview(owner, second + '/../other'));
  await rozWorkspace.request(owner,second,destination);
  closeConnection();
  await initializeDatabase();
  assert.equal(rozWorkspace.status(owner).target,second);
  await flush();
  assert.equal(rozWorkspace.status(owner).directory,second);
  assert.equal(await fs.readFile(path.join(second,'copied.md'),'utf8'),'old notes');
  assert.equal(await fs.readFile(path.join(second,'profile.md'),'utf8'),'hello');
  assert.equal(await fs.readFile(path.join(second,'memory/work.md'),'utf8'),'Topic');
  assert.deepEqual(await fs.readdir(path.join(second,'.cloudcli-roz/history')), backups);
  assert.equal(await fs.readFile(path.join(second,'.cloudcli-roz/consolidation.json'),'utf8'),'{"cursor":1}');
  assert.equal(await fs.readFile(path.join(second,'.cloudcli-roz/main-digests.json'),'utf8'),'{"lastEntryId":1}');
  assert.equal(await read('copied.md'),'old notes');
});

test('reply and manage_task schema upgrades each refresh native Codex main tools once without deleting history', async () => {
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('codex-stage','unused')").run().lastInsertRowid);
  rozService.settings(owner);
  const selection = { ...execution('codex-tools'), provider: 'codex' as const };
  const bind = (session: string) => {
    const id = rozService.ensureRozSession(owner, '', selection);
    sessionsDb.createAppSession(session, 'codex', root);
    sessionsDb.assignProviderSessionId(session, session + '-thread');
    db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(session, id);
    return id;
  };
  const old = bind('old-stage-tools');
  db.prepare("UPDATE app_config SET value='1' WHERE key='roz.reply-stage-tools'").run();
  await initializeDatabase();
  const fresh = bind('new-stage-tools');
  assert.notEqual(fresh, old);
  await initializeDatabase();
  assert.equal(rozService.ensureRozSession(owner, '', selection), fresh);
  assert.equal(sessionsDb.getSessionById('old-stage-tools')?.provider_session_id, 'old-stage-tools-thread');

  // Simulate an install already current on every tool except manage_task.
  db.prepare("DELETE FROM app_config WHERE key='roz.manage-requirement-tools'").run();
  await initializeDatabase();
  const updated = bind('new-manage-tools');
  assert.notEqual(updated, fresh);
  await initializeDatabase();
  assert.equal(rozService.ensureRozSession(owner, '', selection), updated);
  assert.equal(sessionsDb.getSessionById('new-stage-tools')?.provider_session_id, 'new-stage-tools-thread');
  assert.equal(db.prepare('SELECT session_id FROM roz_sessions WHERE id=?').pluck().get(fresh), 'new-stage-tools');
});

test('first context migration rotates an existing native Codex schema once and preserves the old binding', () => {
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('old-codex','unused')").run().lastInsertRowid);
  const selection = { ...execution('codex-tools'), provider: 'codex' as const };
  const old = rozService.ensureRozSession(owner, '', selection);
  sessionsDb.createAppSession('old-main-tools', 'codex', root);
  db.prepare("UPDATE sessions SET provider_session_id='old-thread' WHERE session_id='old-main-tools'").run();
  db.prepare("UPDATE roz_sessions SET session_id='old-main-tools' WHERE id=?").run(old);
  rozService.settings(owner);
  const fresh = rozService.ensureRozSession(owner, '', selection);
  assert.notEqual(fresh, old);
  rozService.settings(owner);
  assert.equal(rozService.ensureRozSession(owner, '', selection), fresh);
  assert.ok(db.prepare('SELECT id FROM roz_sessions WHERE id=?').get(old));
});

test('task questions survive supplements, validate references, and deliver a text-only answer once', async () => {
  const { taskEvents, referencedEvent, taskContext } = await import('../roz-events.js');
  const db = getConnection();
  const item = rozService.create(1, execution('events'), {
    title: 'Delivery', requirement: 'Find a fact', criteria: 'Answer in chat', requiresApproval: false,
  });
  const claim = () => db.prepare(`UPDATE roz_runs SET state='active' WHERE id=(SELECT id FROM roz_runs WHERE task_id=? AND state='queued' ORDER BY seq LIMIT 1) RETURNING ${ROZ_RUN_COLS}`)
    .get(item.id) as RozRun;
  const first = claim();
  reportResult(first, 'q1', { outcome: 'waiting', digest: 'Identified version ambiguity', question: 'Which version?', summary: 'Need version', artifacts: [] });
  settle(first, 'succeeded', '');
  const pending = rozService.task(1, item.id);
  const question = taskEvents(1, 0).find(event => event.task === item.id)!;
  assert.equal(question.run, pending.questionId);
  assert.equal(question.body, 'Need version\n\n' + pending.question);
  for (const prefix of ['roz', 'assistant']) {
    const quote = `[Delivery](/${prefix}#${prefix}-event-${question.id}) keep it`;
    assert.equal(referencedEvent(1, quote)?.reference, pending.questionId);
    assert.equal(referencedEvent(2, quote), undefined);
    const selection = `[Delivery](/${prefix}#${prefix}-event-${question.id})\n\n> Which version?\n\nv2`;
    assert.deepEqual(referencedEvent(1, selection), {
      taskId: item.id, kind: 'question', reference: pending.questionId, body: question.body,
    });
    assert.equal(referencedEvent(2, selection), undefined);
    assert.equal(referencedEvent(1, `[Delivery](/${prefix}#${prefix}-event-999999999)\n\n> Which version?`), undefined);
    const taskLink = `[Delivery](/${prefix}/tasks/${item.id}) keep it`;
    assert.equal(referencedEvent(1, taskLink)?.taskId, item.id);
    assert.equal(referencedEvent(2, taskLink), undefined);
    assert.equal(referencedEvent(1, `[Delivery](/${prefix}/tasks/${item.id}#artifact-v1)`)?.taskId, item.id);
  }
  rozService.reply(1, item.id, { revision: pending.revision, body: 'Keep it short' });
  assert.equal(rozService.task(1, item.id).questionId, pending.questionId);
  assert.ok(taskContext(1).questions.length);
  assert.equal(rozService.detail(1, item.id).task.displayStatus, 'waiting');
  const second = claim();
  reportResult(second, 'q2', { outcome: 'waiting', digest: '  ', question: 'Which version?', summary: 'Need version', artifacts: [] });
  settle(second, 'succeeded', '');
  const revised = rozService.task(1, item.id);
  assert.notEqual(revised.questionId, pending.questionId);
  // Both events have the same text. Only the event id distinguishes the two questions.
  for (const questionId of [pending.questionId, revised.questionId]) {
    const event = taskEvents(1, 0).find(entry => entry.task === item.id && entry.run === questionId && entry.kind === 'question')!;
    const selected = `[Delivery](/roz#roz-event-${event.id})\n\n> Which version?\n\nv2`;
    assert.equal(referencedEvent(1, selected)?.reference, questionId);
  }
  assert.throws(() => rozService.reply(1, item.id, { revision: revised.revision, questionId: pending.questionId, body: 'v2' }));
  rozService.reply(1, item.id, { revision: revised.revision, questionId: revised.questionId, body: 'v2' });
  const final = claim();
  reportResult(final, 'done', { outcome: 'completed', summary: '42', artifacts: [] });
  settle(final, 'succeeded', '');
  settle(final, 'succeeded', '');
  assert.equal(rozService.task(1, item.id).status, 'completed');
  const deliveries = taskEvents(1, question.id).filter(event => event.task === item.id && event.kind === 'delivery');
  assert.equal(db.prepare('SELECT digest FROM roz_tasks WHERE id=?').pluck().get(item.id), 'Identified version ambiguity');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].body, '42');
  assert.deepEqual(taskEvents(2, 0), []);
  const interactionHistory = db
    .prepare('SELECT id, status FROM roz_interactions WHERE task_id = ? ORDER BY rowid ASC')
    .all(item.id);
  assert.deepEqual(interactionHistory, [
    { id: pending.questionId, status: 'cancelled' },
    { id: revised.questionId, status: 'answered' },
  ]);
});

test('quoted links resolve in order, deduplicate by event identity and ignore foreign or missing records', async () => {
  const { referencedEvents, referencedEvent } = await import('../roz-events.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('quotes','unused')").run().lastInsertRowid);
  const create = (user: number) => {
    const task = rozService.create(user, execution('events'), {
      title: 'Same title', requirement: 'Check', criteria: 'Report', requiresApproval: false,
    });
    const [run] = rozService.detail(user, task.id).runs;
    const event = (body: string) => rozDb.insertTaskEventMessage({ ...run, owner: user, task: task.id }, 'delivery', body, Date.now());
    return { id: task.id, run: run.id, event };
  };
  const local = create(owner);
  const other = create(1);
  const first = local.event('First');
  const request = [
    `text [foreign](/roz/tasks/${other.id}) [foreign](/assistant#assistant-event-${other.event('Private')})`,
    '[gone](/roz/tasks/missing) [gone](/roz#roz-event-999999999)',
    `[one](/assistant#assistant-event-${first}) [same](/roz#roz-event-${local.event('Later')})`,
    `[details](/roz/tasks/${local.id}?view=all#artifact-x)[alias](/assistant/tasks/${local.id})`,
  ].join('\n');
  const delivery = { taskId: local.id, kind: 'delivery', reference: local.run, body: 'First' };
  assert.deepEqual(referencedEvents(owner, request), [
    delivery, { taskId: local.id, kind: 'task', reference: local.id, body: 'Same title' },
  ]);
  assert.deepEqual(referencedEvent(owner, request), delivery);
  const link = `[example](/roz#roz-event-${first})`;
  for (const example of [
    '`' + link + '`', 'before ``x` ' + link + ' `` after', 'a `line\n' + link + '\nend`',
    '```log\n' + link + '\n```', '  ~~~~ts\r\n~~~\r\n' + link + '\r\n~~~~~  ',
    '````\n```\n' + link + '\n````', '> ~~~\n> ' + link + '\n> ~~~',
    '1) ```log\n   ' + link + '\n   ```', '```\n' + link, '~~~\n' + link,
    '\\' + link, '!' + link, `[x](/roz#assistant-event-${first})`, `[x](/roz/tasks/${local.id}/else)`,
  ]) assert.deepEqual(referencedEvents(owner, example), [], example);
  assert.deepEqual(referencedEvents(owner, 'unmatched ` ' + link), [delivery]);
  assert.deepEqual(referencedEvents(owner, '```js\n' + link + '\n```\n' + link), [delivery]);
  assert.deepEqual(referencedEvents(owner, link.replace('example', '[test] `code`')), [delivery]);
  assert.deepEqual(referencedEvents(owner, '['.repeat(30000) + ' text ' + link), [delivery]);
});

test('main chat references scope MCP replies and management to each quoted task and its own questions', async (t) => {
  const { rozDb } = await import('@/modules/database/index.js');
  const { runRozChat } = await import('../roz-session.js');
  const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
  const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
  const { parseRozRunInput } = await import('../roz.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('multi-chat','unused')").run().lastInsertRowid);
  const selection = execution('quotes');
  rozService.saveSettings(owner, { model: selection.model });
  const binding = rozService.ensureRozSession(owner, '', selection);
  const { directory } = rozDb.getRozSessionForEnsure(owner, binding)!;
  const session = 'multi-quote-chat';
  sessionsDb.createAppSession(session, selection.provider, directory);
  rozDb.attachRuntimeSession(binding, session);
  const create = (title: string) => rozService.create(owner, selection, {
    title, requirement: 'Check', criteria: 'Report', requiresApproval: false,
  }).id;
  const report = (id: string, question = '') => {
    const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? AND state='queued' RETURNING ${ROZ_RUN_COLS}`).get(id) as RozRun;
    const { eventId } = reportResult(run, 'report', {
      outcome: question ? 'waiting' : 'completed', summary: 'Report', question, artifacts: [],
    });
    settle(run, 'succeeded', '');
    return eventId;
  };
  const a = create('A'), b = create('B'), c = create('C');
  const delivery = `[A](/roz#roz-event-${report(a)})`;
  const old = `[B](/roz#roz-event-${report(b, 'Old?')})`;
  const target = (taskId: string) => ({ taskId, revision: rozService.task(owner, taskId).revision });
  rozService.reply(owner, b, { ...target(b), body: 'Clarify' });
  const question = `[B](/assistant#assistant-event-${report(b, 'Which?')})`;
  const questionId = rozService.task(owner, b).questionId;
  const hidden = `[C](/roz/tasks/${c})`;
  const request = [delivery, 'Thanks. `' + hidden + '`', '~~~', hidden, '~~~', `[B](/assistant/tasks/${b}) ${old} ${question} v2`].join('\n');
  const writer = { userId: owner, send() {} };
  const replyError = 'The reply must target the quoted task and its original question. Check its current state.';
  const manageError = 'Select the task in the quoted message.';
  function tools() {
    const context = resolveActiveRozContext(directory, session)!;
    const input = parseRozRunInput(context.context!);
    assert.ok(!input.task);
    async function call(name: string, args: Record<string, unknown>, error?: string) {
      const response = await handleRozMcpJsonRpc(context.capability, {
        id: 1, method: 'tools/call', params: { name, arguments: args },
      });
      assert.equal(response.status, 200);
      const result = response.payload!.result!;
      const value = (result.content as { text: string }[])[0].text;
      assert.equal(Boolean(result.isError), Boolean(error), value);
      if (error) assert.equal(value, error);
      return value;
    }
    return {
      input,
      call,
      createTask: async (title: string) => JSON.parse(await call('create_task', {
        title, requirement: 'Check', criteria: 'Report', requiresApproval: false,
      })).id as string,
      reply: (id: string, answer?: string, error?: string) =>
        call('reply_to_task', { ...target(id), body: 'v2', questionId: answer }, error),
      pause: (id: string, error?: string) => call('manage_task', { ...target(id), action: 'pause' }, error),
    };
  }
  await t.test('only delivery quotes allow adding a task created in this turn and conversation to a waiting batch', async () => {
    const batch = rozService.create(owner, selection, {
      title: 'Integrate', requirement: 'Merge', criteria: 'Test', requiresApproval: false, dependsOn: [c],
    });
    const edit = { ...target(batch.id), action: 'dependencies' };
    let previous = '';
    for (const quote of [question, `${delivery} ${question}`, hidden]) {
      await runRozChat(session, owner, quote, writer, async () => {
        const { call, createTask } = tools();
        previous = await createTask('Earlier work');
        await call('manage_task', { ...edit, dependsOn: [c, previous] }, manageError);
      });
    }
    await runRozChat(session, owner, delivery, writer, async () => {
      const { call, createTask } = tools();
      await call('manage_task', { ...edit, dependsOn: [c, previous] }, manageError);
      const fresh = await createTask('New work');
      await call('manage_task', { ...edit, dependsOn: [a] }, manageError);
      const dependsOn = [c, fresh];
      for (const action of ['stop', 'pause', 'resume', 'reschedule', 'update_requirement', 'execution', 'sensor']) {
        await call('manage_task', { ...edit, action, dependsOn }, manageError);
      }
      // Even a matching creator must not authorize a dependency from another conversation.
      const { rozThreads } = await import('../roz-threads.service.js');
      const side = rozThreads.create(owner, { clientToken: 'other-thread' });
      const other = await createTask('Other work');
      db.prepare('UPDATE roz_tasks SET origin_thread_id=? WHERE id=?').run(side.id, other);
      await call('manage_task', { ...edit, dependsOn: [other] }, manageError);
      await call('manage_task', { ...edit, ...target(other), dependsOn }, 'Return to the originating conversation to change this task.');
      await call('manage_task', { ...edit, dependsOn: [batch.id, fresh] }, rozStrings().dependencyCycle);
      await call('manage_task', { ...edit, ...target(c), dependsOn: [fresh] }, rozStrings().actionUnavailable);
      await call('manage_task', { ...edit, dependsOn });
      assert.deepEqual(rozService.task(owner, batch.id).dependsOn, dependsOn);
    });
  });
  await runRozChat(session, owner, delivery, writer, async () => {
    const { input, reply, pause } = tools();
    assert.equal(input.quotedEvent?.taskId, a);
    assert.equal(input.quotedEvents, undefined);
    assert.deepEqual(parseRozRunInput(JSON.stringify({ quotedEvent: input.quotedEvent })), {
      instructions: '', profile: '', memory: '', request: '', quotedEvent: input.quotedEvent,
    });
    await reply(b, questionId, replyError);
    await pause(b, manageError);
  });
  await runRozChat(session, owner, old, writer, async () => {
    // Even a valid current questionId cannot replace the single quoted stale one.
    const { reply } = tools();
    await reply(b, questionId, replyError);
    await reply(b, undefined, replyError);
  });
  await runRozChat(session, owner, request, writer, async () => {
    const { input, reply, pause } = tools();
    await reply(c, undefined, replyError);
    await pause(c, manageError);
    await reply(b, undefined, replyError);
    await reply(b, 'wrong', replyError);
    await reply(b, questionId);
    await reply(a);
    await pause(b);
    await pause(a);
    assert.ok(input.quotedEvents);
    assert.deepEqual(input.quotedEvent, input.quotedEvents[0]);
    assert.deepEqual(input.quotedEvents.map(({ kind }) => kind), ['delivery', 'task', 'question', 'question']);
    assert.deepEqual(input.quotedEvents[3], { taskId: b, kind: 'question', reference: questionId, body: 'Report\n\nWhich?' });
  });
  assert.equal(rozService.task(owner, b).status, 'paused');
  assert.equal(rozService.task(owner, c).status, 'queued');
  await runRozChat(session, owner, '`' + delivery + '`', writer, async () => {
    const { input, reply, pause } = tools();
    assert.equal(input.quotedEvent, undefined);
    await reply(c);
    await pause(c);
  });
});

test('Antigravity tasks sharing a directory receive separate turn capabilities, revoked on recovery and completion', async () => {
  const { randomBytes } = await import('node:crypto');
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const { handleRozMcpJsonRpc, requiredRozTools } = await import('../roz-mcp.js');
  const { rozContext } = await import('../roz-context-store.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('task-reader','unused')").run().lastInsertRowid);
  const topic = 'work';
  const content = '---\ntitle: Work\ndescription: Rules\n---\nPrivate topic';
  const memoryTopics = [{ topic, filename: 'work.md', summary: 'Work · Rules' }];
  rozContext.save(owner, { memory: 'Private main' });
  rozContext.update(owner, 'memory', { topic, content, mode: 'replace', summary: 'fixture' });
  function start(name: string) {
    const selection = { ...execution('acp-default'), provider: 'antigravity' as const };
    const task = rozService.create(owner, selection, {
      title: name, requirement: name, criteria: 'Reply', requiresApproval: false,
    });
    const [run] = rozService.detail(owner, task.id).runs;
    const session = `app-${task.id}`;
    sessionsDb.createAppSession(session, selection.provider, root);
    sessionsDb.assignOwner(session, owner);
    const { submissionId } = sessionControlService.enqueue(owner, session, name);
    const queued = db.prepare('SELECT input FROM roz_runs WHERE id=?').pluck().get(run.id) as string;
    assert.deepEqual(JSON.parse(queued).memoryTopics, memoryTopics);
    assert.doesNotMatch(queued, /Private/);
    sessionControlDb.transition(submissionId, ['queued'], 'running');
    const capability = randomBytes(32).toString('hex');
    db.prepare(`UPDATE roz_sessions SET session_id=?, cwd=? WHERE task_id=?`).run(session, root, task.id);
    db.prepare(`UPDATE roz_runs SET session_id=?, submission_id=?, capability=?, state='active', reporting_mode='tools' WHERE id=?`)
      .run(session, submissionId, capability, run.id);
    db.prepare(`UPDATE roz_tasks SET status='running' WHERE id=?`).run(task.id);
    return { session, submissionId, task, capability: findActiveRozContext(root, session, submissionId)!.capability };
  }
  const first = start('first credential');
  const second = start('second credential');
  const bind = (submission: string, session: string) =>
    dispatchIdentity.run(submission, () => resolveActiveRozContext(root, session, true));
  const list = (token: string) => handleRozMcpJsonRpc(token, { id: 1, method: 'tools/list' });
  assert.throws(() => bind(first.submissionId, second.session));
  for (const turn of [first, second]) {
    const bound = bind(turn.submissionId, turn.session);
    assert.equal(bound?.task, turn.task.id);
    assert.equal(bound.capability, turn.capability);
    assert.equal(JSON.parse(bound.context!).task.id, turn.task.id);
    assert.equal(JSON.parse(bound.context!).memory, '');
    assert.deepEqual(JSON.parse(bound.context!).memoryTopics, memoryTopics);
    assert.doesNotMatch(bound.context!, /Private/);
    const tools = (await list(bound.capability)).payload?.result?.tools as Array<{ name: string }>;
    assert.deepEqual(tools.map(tool => tool.name), ['notify_user', 'ask_user', 'deliver_result', 'read_memory',
      'list_activity_digests', 'list_sessions', 'search_sessions', 'read_session', 'list_tasks', 'get_task', 'read_artifact', 'list_followups', 'read_followup']);
    assert.deepEqual(requiredRozTools(turn.task.id), tools.map(tool => tool.name));
  }
  const call = async (name: string, args: object, error = false) => {
    const reply = await handleRozMcpJsonRpc(second.capability, { id: 2, method: 'tools/call', params: { name, arguments: args } });
    const result = reply.payload!.result!;
    const text = (result.content as { text: string }[])[0].text;
    assert.equal(Boolean(result.isError), error, text);
    return error ? text : JSON.parse(text);
  };
  const before = rozService.detail(owner, second.task.id);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE task_id=?').run(first.session, second.task.id);
  assert.equal((await list(second.capability)).status, 401);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE task_id=?').run(second.session, second.task.id);
  const changes = db.prepare('SELECT total_changes()').pluck();
  const count = changes.get();
  assert.deepEqual(await call('read_memory', {}), { memoryTopics });
  assert.deepEqual(await call('read_memory', { topic }), rozContext.read(owner, topic));
  const main = await call('read_memory', { main: true });
  assert.equal(main.content, 'Private main');
  assert.match(main.version, /^[a-f0-9]{64}$/);
  assert.match(await call('read_memory', { topic, main: true }, true), /topic.*main|main.*topic/);
  await call('read_memory', { main: 'false' }, true);
  await call('read_memory', { topic: '../profile' }, true);
  for (const name of ['update_profile', 'update_memory']) {
    await call(name, { mode: 'replace', content: 'no', summary: 'task' }, true);
  }
  assert.equal(changes.get(), count);
  assert.deepEqual(rozService.detail(owner, second.task.id), before);
  rozContext.update(owner, 'memory', { topic, mode: 'delete', summary: 'removed' });
  assert.deepEqual(await call('read_memory', {}), { memoryTopics: [] });
  db.prepare("UPDATE roz_runs SET input=json_set(input,'$.memory','Private old') WHERE task_id=?").run(first.task.id);
  sessionControlDb.transition(first.submissionId, ['running'], 'interrupted');
  resumeRozRun(first.session, 'Continue without repeating finished work.');
  assert.equal((await list(first.capability)).status, 401);
  assert.throws(() => bind(first.submissionId, first.session));
  const [replacement] = sessionControlDb.queued().filter(row => row.sessionId === first.session);
  assert.throws(() => bind(replacement.submissionId, first.session));
  sessionControlDb.transition(replacement.submissionId, ['queued'], 'running');
  const resumed = bind(replacement.submissionId, first.session)!;
  assert.notEqual(resumed.capability, first.capability);
  assert.equal(JSON.parse(resumed.context!).restartInstruction, replacement.content);
  assert.equal(JSON.parse(resumed.context!).memory, '');
  assert.equal(JSON.parse(resumed.context!).memoryTopics, undefined);
  for (const deletion of [1, 2]) {
    db.prepare('UPDATE roz_tasks SET deletion=? WHERE id=?').run(deletion, second.task.id);
    await call('read_memory', { main: true }, true);
  }
  db.prepare('UPDATE roz_tasks SET deletion=0 WHERE id=?').run(second.task.id);
  rozService.ensureRozSession(owner, second.task.id, execution('new binding'), true);
  assert.equal((await list(second.capability)).status, 401);
  sessionControlDb.transition(replacement.submissionId, ['running'], 'succeeded');
  assert.equal((await list(resumed.capability)).status, 401);
});

test('main manage_task edits recurring requirements and criteria without scheduling work', async () => {
  const { rozDb } = await import('@/modules/database/index.js');
  const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
  const { runRozChat } = await import('../roz-session.js');
  const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('edit-chat','unused')").run().lastInsertRowid);
  const selection = execution('edit');
  rozService.saveSettings(owner, { model: selection.model });
  const binding = rozService.ensureRozSession(owner, '', selection);
  const { directory } = rozDb.getRozSessionForEnsure(owner, binding)!;
  const session = 'edit-chat';
  sessionsDb.createAppSession(session, selection.provider, directory);
  rozDb.attachRuntimeSession(binding, session);
  const original = { title: 'Check', requirement: 'Inspect', criteria: 'Report', requiresApproval: false };
  const once = rozService.create(owner, selection, original);
  const { id } = rozService.create(owner, selection, { ...original, cron: '0 8 * * *', timezone: 'UTC' });
  rozService.reply(owner, id, { revision: rozService.task(owner, id).revision, body: 'Check now' });
  const state = db.prepare('UPDATE roz_runs SET state=? WHERE task_id=?');
  const current = () => rozService.task(owner, id);
  const runs = () => rozDb.listTaskRuns(owner, id);
  const triggers = rozDb.listTaskTriggers(id);
  const writer = { userId: owner, send() {} };
  const action = 'update_requirement';
  async function edit(args: Record<string, unknown>, error?: string) {
    const { capability } = resolveActiveRozContext(directory, session)!;
    const { payload } = await handleRozMcpJsonRpc(capability, { id: 1, method: 'tools/call', params: {
      name: 'manage_task', arguments: { action, taskId: id, ...args },
    } });
    const result = payload!.result!;
    const value = (result.content as { text: string }[])[0].text;
    assert.equal(Boolean(result.isError), Boolean(error), value);
    if (error) return assert.equal(value, error);
    return JSON.parse(value);
  }
  await runRozChat(session, owner, 'Check guards', writer, async () => {
    const args = { revision: current().revision, criteria: 'New' };
    await edit({ ...args, taskId: once.id, revision: once.revision }, rozStrings().actionUnavailable);
    rozService.change(owner, once.id, { action: 'stop', revision: once.revision });
    for (const status of ['queued', 'active']) {
      state.run(status, id);
      await edit(args, rozStrings().recurringBusy);
    }
    state.run('succeeded', id);
    rozDb.createInteraction({ id: 'edit-question', owner, taskId: id, kind: 'question', prompt: 'Proceed?' });
    await edit(args, rozStrings().recurringBusy);
    rozDb.cancelPendingInteractions(id);
    await edit({ ...args, revision: args.revision - 1 }, rozStrings().taskChanged);
    await edit({ revision: args.revision }, rozStrings().badSubmission);
  });
  const history = runs();
  assert.ok((current().nextCheck ?? 0) > 0);
  for (const patch of [{ requirement: 'Short', criteria: 'Brief' }, { criteria: 'Detailed' }, { requirement: 'Long' }]) {
    await runRozChat(session, owner, 'Edit', writer, async () => {
      const before = current();
      const args = { revision: before.revision, ...patch };
      const started = Date.now();
      const saved = await edit(args);
      assert.ok(saved.updated >= started);
      assert.deepEqual(await edit(args), saved);
      await edit({ ...args, criteria: 'Different' }, rozStrings().replayMismatch);
      assert.deepEqual(saved, { ...before, ...patch, revision: before.revision + 1, updated: saved.updated });
      assert.deepEqual(current(), saved);
      assert.deepEqual(runs(), history);
      assert.deepEqual(rozDb.listTaskTriggers(id), triggers);
    });
  }
  for (const change of ['stop', 'delete']) {
    const { revision } = rozService.change(owner, id, { action: change, revision: current().revision });
    assert.throws(() => rozService.change(owner, id, { action, revision, criteria: 'New' }), { statusCode: 409 });
  }
});

test('recurring edits and manual runs use guarded, replayable commands without moving the trigger', async t => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('manual','unused')").run().lastInsertRowid);
  const { id } = rozService.create(owner, execution('manual'), {
    title: 'Inspect', requirement: 'Original', criteria: 'Report', requiresApproval: true,
    cron: '0 8 * * *', timezone: 'Asia/Shanghai', review: { enabled: true },
  });
  const current = () => rozService.task(owner, id);
  rozService.reply(owner, id, { revision: current().revision, body: 'Check now' });
  const edit = { action: 'update_requirement', revision: current().revision, requirement: 'Updated', requestId: 'edit' };
  const run = { action: 'run_now', revision: edit.revision, requestId: 'manual' };
  const send = (payload: Record<string, unknown>) => executeTaskCommand(owner, id, payload);
  const conflict = { statusCode: 409 };
  for (const state of ['queued', 'active']) {
    db.prepare('UPDATE roz_runs SET state=? WHERE task_id=?').run(state, id);
    await assert.rejects(send(edit), conflict);
    await assert.rejects(send(run), conflict);
  }
  db.prepare("UPDATE roz_runs SET state='succeeded' WHERE task_id=?").run(id);
  const before = db.prepare('SELECT * FROM roz_runs WHERE task_id=?').get(id);
  const triggers = () => rozDb.listTaskTriggers(id);
  const original = triggers();
  await assert.rejects(executeTaskCommand(1, id, edit), { statusCode: 404 });
  for (const requirement of ['  ', 'x'.repeat(50001)]) {
    await assert.rejects(send({ ...edit, requirement }), { statusCode: 400 });
  }
  const unchanged = current();
  await assert.rejects(send({ action: edit.action, revision: edit.revision, requestId: 'missing' }), { statusCode: 400 });
  for (const criteria of [null, '  ', 'x'.repeat(8001)]) {
    await assert.rejects(send({ ...edit, criteria }), { statusCode: 400 });
  }
  assert.deepEqual(current(), unchanged);
  // Replay the existing UI's requirement-only HTTP command through the shared command handler.
  const { default: express } = await import('express');
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use(express.json(), (req, _res, next) => { Object.assign(req, { user: { id: owner } }); next(); });
  app.use(rozRouter());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/tasks/${id}/commands`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit),
  });
  assert.equal(response.status, 200);
  const saved = await response.json() as ReturnType<typeof current>;
  assert.equal(saved.revision, edit.revision + 1);
  assert.equal(saved.requirement, 'Updated');
  assert.equal(saved.criteria, unchanged.criteria);
  assert.equal(saved.nextCheck, unchanged.nextCheck);
  assert.deepEqual(await send(edit), saved);
  await assert.rejects(send({ ...edit, requestId: 'stale' }), conflict);
  await assert.rejects(send({ ...edit, requirement: 'mismatch' }), conflict);
  assert.deepEqual(db.prepare('SELECT * FROM roz_runs WHERE task_id=?').all(id), [before]);
  assert.deepEqual(triggers(), original);
  const timing = { action: 'reschedule', revision: saved.revision, requestId: 'time', cron: '0 9 * * *' };
  await assert.rejects(send(timing), { statusCode: 400 });
  const changed = await send({ ...timing, timezone: 'Asia/Shanghai' });
  assert.notEqual(changed.nextCheck, saved.nextCheck);
  assert.equal(changed.trackingZone, 'Asia/Shanghai');
  assert.equal(rozService.detail(owner, id).runs.length, 1);
  const paused = await send({ action: 'pause', revision: changed.revision, requestId: 'pause' });
  await assert.rejects(send({ ...run, revision: paused.revision }), conflict);
  const updated = await send({ ...edit, requestId: 'paused-edit', revision: paused.revision, requirement: 'Future', criteria: ' Brief ' });
  assert.equal(updated.status, 'paused');
  const enabled = await send({ action: 'resume', revision: updated.revision, requestId: 'resume' });
  run.revision = enabled.revision;
  const policy = (paused: boolean, dailyRunLimit = 0) => rozDb.saveGovernance(owner, { paused, dailyRunLimit, maxConcurrentRuns: 0 });
  policy(true);
  await assert.rejects(send(run), conflict);
  policy(false, 1);
  await assert.rejects(send(run), conflict);
  policy(false);
  const setDue = db.prepare('UPDATE roz_triggers SET next_fire_at=? WHERE task_id=?');
  for (const delta of [-1, 5000]) {
    setDue.run(Date.now() + delta, id);
    await assert.rejects(send(run), conflict);
  }
  setDue.run(Date.now() + 600000, id);
  db.prepare('UPDATE roz_triggers SET last_fired_at=? WHERE task_id=?').run(Date.now(), id);
  await assert.rejects(send(run), conflict);
  db.prepare('UPDATE roz_triggers SET last_fired_at=NULL WHERE task_id=?').run(id);
  const plan = triggers();
  const [receipt, retry] = await Promise.all([send(run), send(run)]);
  assert.deepEqual(retry, receipt);
  assert.equal(receipt.revision, run.revision + 1);
  await assert.rejects(send({ ...run, requestId: 'race' }), conflict);
  await assert.rejects(send({ ...run, requestId: 'busy', revision: receipt.revision }), conflict);
  const pending = db.prepare("SELECT *, task_id AS task FROM roz_runs WHERE task_id=? AND state='queued'").all(id) as
    Array<RozRun & { trigger_id: string | null; scheduled_for: string | null }>;
  assert.equal(pending.length, 1);
  assert.ok('queuedRunId' in receipt && receipt.queuedRunId === pending[0].id);
  assert.equal(pending[0].trigger_id, null);
  assert.equal(pending[0].scheduled_for, null);
  const context = JSON.parse(pending[0].input);
  assert.match(context.request, /manual.*approval.*review/i);
  assert.doesNotMatch(context.request, /even if nothing changed/i);
  assert.equal(context.task.requirement, 'Future');
  assert.equal(context.task.criteria, 'Brief');
  assert.equal(context.task.approval, 1);
  assert.equal(context.task.reviewPolicy.enabled, true);
  db.prepare("UPDATE roz_runs SET state='active', reporting_mode='tools' WHERE id=?").run(pending[0].id);
  assert.ok(rozDb.needsExecutorReport(pending[0].id));
  settle(pending[0], 'succeeded', '');
  assert.equal(rozService.detail(owner, id).runs[0].state, 'failed');
  assert.deepEqual(triggers(), plan);
  assert.deepEqual(await send(run), receipt);
});

test('rotating an idle recurring executor archives atomically, replays and preserves the next check', async t => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const { sessionsService } = await import('@/modules/providers/index.js');
  const { queueDueChecks } = await import('../roz.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('rotation','unused')").run().lastInsertRowid);
  const item = rozService.create(owner, execution('rotate'), {
    title: 'Routine', requirement: 'Inspect', criteria: 'Report', requiresApproval: false,
    cron: '*/20 * * * *', timezone: 'UTC',
  });
  const { id } = item;
  const current = () => rozService.task(owner, id);
  const binding = () => rozDb.findLatestRozSession(owner, id)!;
  const triggers = () => rozDb.listTaskTriggers(id);
  const rotate = (requestId: string, options = {}) => executeTaskCommand(owner, id, {
    action: 'rotate_session', requestId, revision: current().revision, ...options,
  });
  const conflict = { statusCode: 409 };
  rozService.reply(owner, id, { revision: item.revision, body: 'First check' });
  const first = rozDb.listEligibleRuns().find(row => row.task === id)!;
  assert.ok(rozDb.claimQueuedRun(first.id, first.input, 'first-token', 'tools'));
  const old = first.rozSessionId;
  const session = 'previous-executor';
  sessionsDb.createAppSession(session, 'opencode', root);
  rozDb.attachRuntimeSession(old, session);
  rozDb.setRunSession(first.id, session);
  settle(first, 'succeeded', '');
  assert.equal(current().latestSessionId, session);
  const running = t.mock.method(sessionsService, 'listRunningSessions', async () => [{ sessionId: session }]);
  await assert.rejects(rotate('running'), conflict);
  // A new question may arrive during the asynchronous provider check without a revision bump.
  running.mock.mockImplementationOnce(async () => {
    rozDb.createInteraction({ id: 'rotate-race', owner, taskId: id, kind: 'question', prompt: 'Proceed?' });
    return [];
  });
  await assert.rejects(rotate('race'), conflict);
  rozDb.cancelPendingInteractions(id);
  running.mock.mockImplementation(async () => []);
  await assert.rejects(rotate('invalid', { archivePrevious: 'false' }), { statusCode: 400 });
  const sibling = rozService.ensureRozSession(owner, id, item, false, undefined, 'reviewer');
  rozDb.attachRuntimeSession(sibling, session);
  await assert.rejects(rotate('shared'), conflict);
  rozDb.attachRuntimeSession(sibling, '');
  const before = current();
  const plan = triggers();
  const archive = t.mock.method(sessionsDb, 'updateSessionIsArchived', () => { throw new Error('archive failed'); });
  await assert.rejects(rotate('rollback'), /archive failed/);
  archive.mock.restore();
  assert.deepEqual(current(), before);
  assert.equal(binding().id, old);
  assert.equal(sessionsDb.getSessionById(session)?.isArchived, 0);

  const saved = await rotate('rotate');
  assert.deepEqual(saved, { ...before, latestSessionId: null, revision: before.revision + 1, updated: current().updated });
  const fresh = binding();
  assert.notEqual(fresh.id, old);
  assert.equal(rozDb.getRozSessionRuntimeId(fresh.id), '');
  assert.equal(sessionsDb.getSessionById(session)?.isArchived, 1);
  assert.equal(rozDb.findLatestRozSession(owner, id, 'reviewer')?.id, sibling);
  assert.deepEqual(await rotate('rotate', { revision: before.revision }), saved);
  await assert.rejects(rotate('stale', { revision: before.revision }), conflict);
  assert.equal(binding().id, fresh.id);
  assert.deepEqual(triggers(), plan);
  const history = rozService.detail(owner, id);
  assert.equal(history.task.latestSessionRunState, null);
  assert.equal(history.runCount, 1);
  assert.equal(history.runs[0].session, session);

  sessionsDb.createAppSession('retained', 'opencode', root);
  rozDb.attachRuntimeSession(fresh.id, 'retained');
  rozService.change(owner, id, { action: 'pause', revision: current().revision });
  await rotate('retain', { archivePrevious: false });
  assert.equal(sessionsDb.getSessionById('retained')?.isArchived, 0);
  assert.equal(current().status, 'paused');
  assert.deepEqual(triggers(), plan);
  const next = binding().id;
  assert.notEqual(next, fresh.id);
  rozService.change(owner, id, { action: 'resume', revision: current().revision });
  queueDueChecks(new Date(current().nextCheck!));
  const run = rozDb.listEligibleRuns().find(row => row.task === id)!;
  assert.equal(run.rozSessionId, next);
  await assert.rejects(rotate('queued'), conflict);
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, 'rotation-token', 'tools'));
  await assert.rejects(rotate('active'), conflict);
  settle(run, 'succeeded', '');
  rozDb.createInteraction({ id: 'rotate-question', owner, taskId: id, kind: 'question', prompt: 'Proceed?' });
  await assert.rejects(rotate('question'), conflict);
  rozDb.cancelPendingInteractions(id);
  db.prepare('UPDATE roz_triggers SET enabled=0 WHERE task_id=?').run(id);
  await assert.rejects(rotate('one-off'), conflict);
});

test('recurring commands leave pending review handoffs and unanswered questions intact', async () => {
  const { rozDb } = await import('@/modules/database/index.js');
  const item = rozService.create(1, execution('guards'), {
    title: 'Review', requirement: 'Old', criteria: 'Report', requiresApproval: false,
    cron: '0 8 * * *', timezone: 'UTC', review: { enabled: true },
  });
  const { id, revision } = item;
  const db = getConnection();
  const guard = () => {
    for (const action of ['update_requirement', 'run_now']) {
      assert.throws(() => rozService.change(1, id, { revision, action, requirement: 'New' }), { statusCode: 409 });
    }
  };
  rozService.queueReviewTurn(1, id, 'Review', { action: 'request_review', sourceRun: 'source', summary: '', artifacts: [] }, execution('review'));
  guard();
  assert.equal(rozService.detail(1, id).runs[0].state, 'queued');
  rozDb.cancelQueuedTaskRuns(id);
  rozDb.createInteraction({ id: 'manual-question', owner: 1, taskId: id, kind: 'question', prompt: 'Proceed?' });
  guard();
  assert.equal(rozService.task(1, id).questionId, 'manual-question');
  db.prepare("UPDATE roz_triggers SET enabled=0 WHERE task_id=?").run(id);
  rozDb.cancelPendingInteractions(id);
  guard();
  rozService.change(1, id, { revision, action: 'stop' });
});

test('detail pages thousands of runs without losing older session lookups or shifting on insert', async t => {
  const { rozDb } = await import('@/modules/database/index.js');
  const { id } = rozService.create(1, execution('pages'), {
    title: 'History', requirement: 'Inspect', criteria: 'Report', requiresApproval: false,
  });
  const db = getConnection();
  sessionsDb.createAppSession('archived-turn', 'opencode', root);
  db.prepare("UPDATE roz_runs SET state='succeeded', session_id='archived-turn' WHERE task_id=?").run(id);
  const insert = db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < ?)
    INSERT INTO roz_runs(id,seq,owner,task_id,revision,roz_session_id,state,model,input)
    SELECT 'page-' || (r.seq+x),r.seq+x,r.owner,r.task_id,r.revision,r.roz_session_id,'succeeded',r.model,'{}'
    FROM n CROSS JOIN (SELECT * FROM roz_runs WHERE task_id=? ORDER BY seq DESC LIMIT 1) r`);
  insert.run(2000, id);
  const first = rozService.detail(1, id);
  assert.equal(first.runCount, 2001);
  assert.equal(first.runs.length, 30);
  assert.ok(first.beforeRun);
  insert.run(1, id);
  const second = rozService.olderRuns(1, id, first.beforeRun);
  assert.equal(second.runs.length, 30);
  assert.deepEqual([...first.runs, ...second.runs], rozDb.listTaskRuns(1, id).slice(1, 61));
  assert.throws(() => rozService.olderRuns(999, id, first.beforeRun!), { statusCode: 404 });
  const { default: express } = await import('express');
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { user: { id: 1 } }); next(); });
  app.use(rozRouter());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/tasks/${id}?beforeRun=`;
  assert.deepEqual(await (await fetch(url + first.beforeRun)).json(), second);
  assert.equal((await fetch(url)).status, 400);
  assert.equal(rozService.taskSession(1, 'archived-turn').taskId, id);
  assert.equal(rozDb.getLatestTaskRunStateAndProtocol(id)?.state, 'succeeded');
});

test('one-off, deferred and recurring deadline runs still fail once without a report', async () => {
  const { queueDueChecks } = await import('../roz.service.js');
  const { taskEvents } = await import('../roz-events.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('empty-owner','unused')").run().lastInsertRowid);
  const due = new Date(Date.now() + 60_000).toISOString();
  const cron = `0 ${(new Date().getUTCHours() + 2) % 24} * * *`;
  for (const timing of [{}, { runAt: due }, { cron, deadline: due }]) {
    const item = rozService.create(owner, execution('baseline'), {
      title: 'Inspect', requirement: 'Checks', criteria: 'Report', requiresApproval: false, ...timing,
    });
    if (timing.runAt || timing.deadline) queueDueChecks(new Date(due));
    else assert.equal(item.status, 'queued');
    const run = db.prepare(`UPDATE roz_runs SET state='active', reporting_mode='tools' WHERE task_id=? AND state='queued'
      RETURNING ${ROZ_RUN_COLS}`).get(item.id) as RozRun;
    assert.ok(run);
    if (timing.deadline) assert.match(JSON.parse(run.input).request, /deadline reached/i);
    settle(run, 'succeeded', 'not a receipt');
    settle(run, 'succeeded', '');
    const { task, runs } = rozService.detail(owner, item.id);
    assert.equal(runs[0].state, 'failed');
    assert.match(runs[0].error, /\[ROZ_MISSING_REPORT\]/);
    assert.equal(task.status, timing.cron ? 'running' : 'failed');
    assert.deepEqual(taskEvents(owner, 0).filter(event => event.task === item.id).map(event => event.kind), ['issue']);
  }
});

test('a manual first check can finish quietly without moving the schedule or hiding real failures', async () => {
  const { queueDueChecks } = await import('../roz.service.js');
  const { taskEvents } = await import('../roz-events.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('quiet-owner','unused')").run().lastInsertRowid);
  const item = rozService.create(owner, execution('quiet'), {
    title: 'Inspect', requirement: 'Checks', criteria: 'Report changes', requiresApproval: false,
    cron: `0 ${(new Date().getUTCHours() + 2) % 24} * * *`, timezone: 'UTC',
  });
  const detail = () => rozService.detail(owner, item.id);
  const activate = () => {
    const run = rozDb.listEligibleRuns().find(row => row.task === item.id);
    assert.ok(run && rozDb.claimQueuedRun(run.id, run.input, 'quiet-token', 'tools'));
    return run;
  };
  const plan = detail().triggers;
  const edited = rozService.change(owner, item.id, {
    action: 'update_requirement', revision: item.revision, requirement: 'Updated checks',
  });
  assert.equal(detail().runCount, 0);
  rozService.change(owner, item.id, { action: 'run_now', revision: edited.revision });
  const manual = activate();
  assert.equal(JSON.parse(manual.input).task.requirement, edited.requirement);
  assert.equal(rozDb.needsExecutorReport(manual.id), false);
  settle(manual, 'succeeded', '');
  assert.deepEqual(detail().runs.map(run => run.state), ['succeeded']);
  assert.equal(detail().task.displayStatus, 'scheduled');
  assert.deepEqual(detail().triggers, plan);
  assert.deepEqual(taskEvents(owner, 0), []);

  rozService.reply(owner, item.id, { revision: detail().task.revision, body: 'Check again' });
  settle(activate(), 'succeeded', '');
  assert.equal(detail().runs[0].state, 'succeeded');
  assert.deepEqual(detail().triggers, plan);

  queueDueChecks(new Date(item.nextCheck!));
  settle(activate(), 'failed', 'permission denied');
  assert.equal(detail().task.status, 'running');
  assert.equal(detail().runs[0].state, 'failed');
  assert.equal(detail().task.summary, 'permission denied');
  const check = () => {
    queueDueChecks(new Date(detail().task.nextCheck!));
    return activate();
  };
  settle(check(), 'succeeded', '');
  assert.equal(detail().runs[0].state, 'succeeded');
  assert.equal(detail().task.summary, '');
  assert.equal(detail().runs[1].error, 'permission denied');

  // Simulate a stale failure left by an older worker across multiple quiet rounds.
  const failure = '执行失败。 [ROZ_MISSING_REPORT]';
  settle(check(), 'failed', failure);
  const previous = check();
  rozDb.settleActiveRun(previous.id, 'succeeded', '');
  settle(check(), 'succeeded', '');
  assert.equal(detail().task.summary, '');

  // A failed retry with a queued reply records an issue but doesn't own the summary.
  settle(check(), 'failed', 'original issue');
  const retry = check();
  rozService.reply(owner, item.id, { revision: detail().task.revision, body: 'Try once more' });
  settle(retry, 'failed', 'retry issue');
  assert.equal(detail().task.summary, 'original issue');
  settle(activate(), 'succeeded', '');
  assert.equal(detail().task.summary, '');

  // notify_user updates the summary without setting the reported flag, even for identical text.
  const { recordTaskEvent } = await import('../roz-events.js');
  settle(check(), 'failed', failure);
  const progress = check();
  recordTaskEvent(progress, 'progress', failure);
  settle(progress, 'succeeded', '');
  assert.equal(detail().task.summary, failure);
  const { rozDigestService } = await import('../roz-digest.service.js');
  const activity = () => rozDigestService.list(owner, { kind:'task' }).items[0];
  const lastResult = activity().lastActivityAt;
  const nextCheck = detail().task.nextCheck!;
  for (let i = 0; i < 2; i++) {
    const quiet = check();
    assert.equal(activity().lastActivityAt, lastResult);
    settle(quiet, 'succeeded', '');
    assert.equal(activity().lastActivityAt, lastResult);
    assert.equal(activity().summary, failure);
  }
  assert.ok(detail().task.nextCheck! > nextCheck);
  const failedAfterProgress = check();
  rozService.reply(owner, item.id, { revision: detail().task.revision, body: 'Retry' });
  settle(failedAfterProgress, 'failed', failure);
  settle(activate(), 'succeeded', '');
  assert.equal(detail().task.summary, failure);
});

test('a bound task can report after its submission ends and retry a delivered occurrence', async () => {
  const { default: express } = await import('express');
  const { randomBytes } = await import('node:crypto');
  const { spawn } = await import('node:child_process');
  const { ROZ_MCP_ENDPOINT_PATH } = await import('../roz-runtime-interceptor.js');
  const { backgroundReportInstructions } = await import('../roz-report.js');
  const { rozMcpRouter } = await import('../roz-mcp.routes.js');
  const { taskEvents } = await import('../roz-events.js');
  const row = rozService.create(1, execution('background'), {
    title: 'Background task', requirement: 'Check later', criteria: 'Notify', requiresApproval: false,
  });
  const db = getConnection();
  sessionsDb.createAppSession('background', 'opencode', root);
  const run = db.prepare(`UPDATE roz_runs SET state='active',session_id='background',reporting_mode='tools',input=json_set(input,'$.reporting','tools') WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(row.id) as RozRun;
  const capability = randomBytes(32).toString('hex');
  db.prepare("UPDATE roz_sessions SET session_id='background',report_token=? WHERE id=?").run(capability, run.rozSessionId);
  db.prepare("UPDATE roz_tasks SET status='running' WHERE id=?").run(row.id);
  // A background handoff is acknowledged while active; the final delivery can arrive later.
  const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
  const progress = {eventKey:'observed-1',message:'still monitoring'};
  const ack = await handleRozMcpJsonRpc(capability, { id: 1, method: 'tools/call', params: { name: 'notify_user', arguments: progress } }, 'background');
  assert.equal(ack.status, 200);
  settle(run, 'succeeded', '');
  const events = () => taskEvents(1, 0).filter(e => e.task === row.id);
  assert.deepEqual(events().map(event => event.kind), ['progress']);
  assert.equal(rozService.detail(1,row.id).runs[0].state, 'succeeded');
  assert.equal(rozService.task(1,row.id).status,'running');
  assert.equal(rozService.detail(1, row.id).task.displayStatus, 'awaitingResult');
  const app = express();
  app.use(ROZ_MCP_ENDPOINT_PATH, express.json(), rozMcpRouter());
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await backgroundReportInstructions('background', capability);
    const script = path.join(root, 'roz-report-clients', 'report.cjs');
    const retry = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [script, 'background', 'notify_user'], {
        env: { ...process.env, SERVER_PORT: String(address.port) },
      });
      let stdout = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error('Detached report failed')));
      child.stdin.end(JSON.stringify(progress));
    });
    assert.equal(retry, (ack.payload!.result!.content as { text: string }[])[0].text);
    const call = async (name: string, args: object) => {
      const response = await fetch('http://127.0.0.1:' + address.port + ROZ_MCP_ENDPOINT_PATH, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + capability, 'X-CloudCLI-Report-Session': 'background' },
        body: JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args} }),
      });
      return (await response.json() as { result: { isError?: boolean } }).result;
    };
    assert.ok((await call('list_tasks', {})).isError);
    assert.ok(!(await call('read_memory', {})).isError);
    assert.equal(events().length, 1);
    await call('notify_user', progress);
    await call('notify_user', progress);
    const result = {eventKey:'alarm-1',summary:'Time is up',digest:'Monitoring finished', nextSteps: [' Continue '],
      files: Array.from({ length: 13 }, (_, i) => ({ path: path.join(root, `file-${i}.md`), change: 'created' })),
      artifacts: [{ title: 'file-0.md', body: 'duplicate label' }, { title: 'Checklist', body: 'finished' }] };
    assert.ok((await call('deliver_result', { ...result, digest: 'x'.repeat(401) })).isError);
    for (const nextSteps of [null, [' /run'], [{ action: 'go' }]]) {
      assert.ok((await call('deliver_result', { ...result, nextSteps })).isError);
    }
    const receipt = await call('deliver_result', result);
    assert.ok(!receipt.isError);
    assert.deepEqual(await call('deliver_result', result), receipt);
    assert.ok((await call('deliver_result', { ...result, nextSteps: [] })).isError);
    assert.deepEqual(events().at(-1)?.nextSteps, ['Continue']);
    const { rozDigestService } = await import('../roz-digest.service.js');
    const [delivery] = rozDigestService.list(1, { query: 'file-9.md', kind: 'task' }).items;
    assert.equal(delivery.summary, result.digest);
    assert.equal(delivery.artifacts.length, 12);
    assert.equal(new Set(delivery.artifacts).size, 12);
    assert.ok(delivery.artifacts.includes('Checklist'));
    assert.ok(delivery.artifacts.includes('file-0.md'));
    assert.deepEqual(Object.keys(delivery).sort(), ['kind','refId','sessionId','provider','projectPath','title',
      'status','summary','openItems','lastActivityAt','link','artifacts'].sort());
    assert.ok((await call('notify_user', {message:'late'})).isError);
    assert.ok((await call('read_memory', { main: true })).isError);
    assert.deepEqual(events().map(e=>e.kind), ['progress','delivery']);
    assert.equal(rozService.task(1,row.id).status,'completed');
  } finally {
    server.close();
  }
});

test('recent updates index only the artifacts of each event without paths or bodies', async () => {
  const { recordTaskEvent, taskContext, taskEvents } = await import('../roz-events.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('context-owner','unused')").run().lastInsertRowid);
  const task = rozService.create(owner, execution('context'), {
    title: 'Report', requirement: 'Compare', criteria: 'Summarize', requiresApproval: false,
  });
  const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(task.id) as RozRun;
  recordTaskEvent(run, 'progress', 'Preparing');
  reportResult(run, 'ready', { outcome: 'completed', summary: 'Inline table',
    artifacts: ['First', 'Second'].map(title => ({ title, body: 'Only on demand' })) });
  const index = rozService.detail(owner, task.id).artifacts.reverse().map(({ id, title, version }) => ({ id, title, version }));
  assert.equal(index.length, 2);
  const { recent } = taskContext(owner);
  assert.equal(recent.length, 2);
  assert.ok(!('artifacts' in recent[0]));
  assert.deepEqual(recent[1].artifacts, index);
  assert.equal(recent[1].body, 'Inline table');
  assert.ok(!JSON.stringify(recent).includes('Only on demand'));
  assert.ok(!taskContext(1).recent.some(row => row.taskId === task.id));
  assert.deepEqual(taskEvents(owner, 0)[1].artifacts.map(a => a.version), [1, 2]);
  settle(run, 'succeeded', '');
});

test('next steps use the full timeline outside the requested page and fail closed on malformed data', async () => {
  const { taskEvents } = await import('../roz-events.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('steps-owner','unused')").run().lastInsertRowid);
  const item = rozService.create(owner, execution('test'), {
    title: 'Steps', requirement: 'Write', criteria: 'Done', requiresApproval: false,
  });
  const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(item.id) as RozRun;
  const { eventId } = reportResult({ ...run, role: 'executor' }, 'steps', { summary: 'Ready', outcome: 'completed', artifacts: [], nextSteps: ['Continue'] });
  const read = () => taskEvents(owner, eventId - 1, null, eventId)[0];
  const saved = db.prepare('SELECT next_steps_json FROM roz_timeline_entries WHERE id=?').pluck().get(eventId) as string;
  const revision = rozService.task(owner, item.id).revision;
  assert.deepEqual(JSON.parse(saved), { version: 1, revision, items: ['Continue'] });
  const set = db.prepare('UPDATE roz_timeline_entries SET next_steps_json=? WHERE id=?');
  for (const invalid of ['{', '{"version":2}', JSON.stringify({ version: 1, revision: revision - 1, items: ['old'] }),
    JSON.stringify({ version: 1, revision, items: ['!bad'] })]) {
    set.run(invalid, eventId);
    assert.equal(read().body, 'Ready');
    assert.equal(read().nextSteps, undefined);
  }
  set.run(saved, eventId);
  rozDb.insertMessage(owner, '', 'assistant', 'more');
  assert.deepEqual(read().nextSteps, ['Continue']);
  assert.ok(!('nextStepsJson' in read()));
  const later = rozDb.insertTaskEventMessage(run, 'progress', 'later', 1);
  assert.equal(read().nextSteps, undefined);
  db.prepare('DELETE FROM roz_timeline_entries WHERE id=?').run(later);
  db.prepare('UPDATE roz_tasks SET status=? WHERE id=?').run('queued', item.id);
  assert.equal(read().nextSteps, undefined);
  db.prepare('UPDATE roz_tasks SET status=? WHERE id=?').run('completed', item.id);
  assert.deepEqual(read().nextSteps, ['Continue']);
  rozDb.insertMessage(owner, '', 'user', 'new');
  assert.equal(read().nextSteps, undefined);
});

test('deleting a task drains its run and keeps its conversation, reported files and artifact versions', async () => {
  const { readFile, mkdir } = await import('node:fs/promises');
  const { reportResult } = await import('../roz-results.js');
  const { taskEvents } = await import('../roz-events.js');
  const { processTaskDeletions } = await import('../roz-deletion.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('deletion-owner','unused')").run().lastInsertRowid);
  const item = rozService.create(owner, execution('test'), {
    title: 'Draft', requirement: 'Write', criteria: 'Return two versions', requiresApproval: false,
  });
  const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(item.id) as RozRun;
  const rozSession = db.prepare('SELECT directory FROM roz_sessions WHERE id=?').get(run.rozSessionId) as { directory: string };
  await mkdir(rozSession.directory, { recursive: true });
  const original = path.join(rozSession.directory, 'draft.txt');
  await writeFile(original, 'original');
  const files = [{ path: original, change: 'created' }];
  const artifacts = ['first', 'second'].map(body => ({ title: 'Draft', body }));
  reportResult({ ...run, role: 'executor' }, 'draft', { summary: 'Ready', outcome: 'completed', artifacts, files, nextSteps: ['Edit'] });
  assert.deepEqual(taskEvents(owner, 0)[0].nextSteps, ['Edit']);
  const revision = rozService.task(owner, item.id).revision;
  assert.throws(() => rozService.change(1, item.id, { revision, action: 'delete' }));
  assert.throws(() => rozService.change(owner, item.id, { revision: revision - 1, action: 'delete' }));
  rozService.change(owner, item.id, { revision, action: 'delete' });
  await processTaskDeletions();
  assert.equal(rozService.task(owner, item.id).status, 'stopping');
  settle(run, 'cancelled', '');
  await processTaskDeletions();
  assert.deepEqual(rozService.list(owner), []);
  assert.throws(() => rozService.detail(owner, item.id));
  const [event] = taskEvents(owner, 0);
  assert.equal(event.deleted, 1);
  assert.equal(event.nextSteps, undefined);
  assert.deepEqual(event.files, files);
  assert.deepEqual(await Promise.all(event.artifacts.map(file => readFile(file.path!, 'utf8'))), ['first', 'second']);
  assert.equal(await readFile(original, 'utf8'), 'original');
  await processTaskDeletions();
  assert.equal(taskEvents(owner, 0).length, 1);
});

test('restart continues an unfinished task once with its original session, execution settings and reporting tools', async t => {
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveRozContext, sessionsService } = await import('@/modules/providers/index.js');
  const { registerRozRestartResumer, resumeSessionsAfterRestart, sessionControlService } = await import('@/modules/session-control/index.js');
  registerRozRestartResumer(resumeRozRun);
  t.after(() => registerRozRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: [{ kind: 'text', content: 'work started' }] }));
  const db = getConnection();
  const selection = { ...execution('restart-model'), effort: 'high' };
  function activeTask(status = 'running', reported = false) {
    const task = rozService.create(1, selection, {
      title: 'Restart probe', requirement: 'Finish once', criteria: 'Deliver', requiresApproval: false,
    });
    const session = 'app-' + task.id;
    const run = db.prepare(`SELECT ${ROZ_RUN_COLS} FROM roz_runs WHERE task_id=?`).get(task.id) as RozRun;
    sessionsDb.createAppSession(session, 'opencode', root);
    sessionsDb.assignProviderSessionId(session, 'native-' + task.id);
    const prior = sessionControlService.enqueue(1, session, 'Original request');
    sessionControlDb.transition(prior.submissionId, ['queued'], 'failed', null, 'Provider did not complete successfully.');
    db.prepare('UPDATE roz_tasks SET status=? WHERE id=?').run(status, task.id);
    db.prepare('UPDATE roz_sessions SET session_id=?, cwd=? WHERE id=?').run(session, root, run.rozSessionId);
    db.prepare(`UPDATE roz_runs SET session_id=?, submission_id=?, state='active', reported=?,
      reporting_mode='tools', input=json_set(input,'$.reporting','tools') WHERE id=?`)
      .run(session, prior.submissionId, Number(reported), run.id);
    sessionsDb.setResumeAfterRestart(session, true);
    return { task, session, run, prior };
  }

  const active = activeTask();
  const followup = activeTask();
  rozService.reply(1, followup.task.id, { body: 'Continue using the revised instructions', revision: 1 });
  const skipped = [activeTask('paused'), activeTask('waiting', true), activeTask('completed', true), activeTask('stopping')];
  const noHistory = activeTask();
  db.prepare('UPDATE sessions SET provider_session_id=NULL WHERE session_id=?').run(noHistory.session);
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
  const detail = rozService.detail(1, active.task.id);
  assert.equal(detail.task.status, 'running');
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0].id, active.run.id);
  assert.equal(detail.runs[0].submission, resume.submissionId);
  sessionControlDb.transition(resume.submissionId, ['queued'], 'running');
  const rozCtx = dispatchIdentity.run(resume.submissionId, () => resolveActiveRozContext(root, active.session));
  assert.equal(rozCtx?.task, active.task.id);
  assert.ok(rozCtx?.capability);
  assert.equal(sessionControlDb.get(active.prior.submissionId, 1)?.state, 'failed');
  assert.deepEqual(rozService.detail(1, followup.task.id).runs.map(run => run.state).sort(), ['interrupted', 'queued']);
  assert.equal(sessionsDb.getSessionById(noHistory.session)?.resume_after_restart, 0);
  assert.equal(rozService.detail(1, noHistory.task.id).runs[0].submission, noHistory.prior.submissionId);
  for (const item of [followup, unrelated, noHistory, ...skipped]) {
    assert.equal(sessionControlDb.queued().some(row => row.sessionId === item.session), false);
  }
});

test('restart reattaches a main conversation to its existing context and tool receipts', async t => {
  const { sessionControlDb } = await import('@/modules/database/index.js');
  const { resolveActiveRozContext, sessionsService } = await import('@/modules/providers/index.js');
  const { registerRozRestartResumer, resumeSessionsAfterRestart, sessionControlService } = await import('@/modules/session-control/index.js');
  registerRozRestartResumer(resumeRozRun);
  t.after(() => registerRozRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: [{ kind: 'text', content: 'Original question' }] }));
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('restart-main','unused')").run().lastInsertRowid);
  const session = 'restart-main-session';
  const restartExec = execution('restart-main');
  const restartRozSession = rozService.ensureRozSession(owner, '', restartExec);
  const run = 'restart-main-active-run';
  db.prepare(
    "INSERT INTO roz_runs(id,seq,owner,kind,task_id,revision,model,input,roz_session_id,state,provider,effort,permission_mode) VALUES (?,(SELECT COALESCE(MAX(seq),0)+1 FROM roz_runs),?,'main',NULL,1,?,?,?,'active',?,?,?)",
  ).run(
    run,
    owner,
    restartExec.model,
    JSON.stringify({ request: 'Original question', authorizedSources: [] }),
    restartRozSession,
    restartExec.provider,
    restartExec.effort,
    restartExec.permissionMode,
  );
  sessionsDb.createAppSession(session, 'opencode', root);
  sessionsDb.assignProviderSessionId(session, 'native-main');
  const original = sessionControlService.enqueue(owner, session, 'Original question');
  sessionControlDb.transition(original.submissionId, ['queued'], 'interrupted');
  db.prepare('UPDATE roz_sessions SET session_id=?, cwd=? WHERE owner=?').run(session, root, owner);
  db.prepare(`UPDATE roz_runs SET state='active', session_id=?, submission_id=?,
    input=json_set(input,'$.authorizedSources',json('[]')) WHERE id=?`).run(session, original.submissionId, run);
  sessionsDb.setResumeAfterRestart(session, true);
  await resumeSessionsAfterRestart();
  const [next] = sessionControlDb.queued().filter(row => row.sessionId === session);
  assert.equal(next.userId, owner);
  sessionControlDb.transition(next.submissionId, ['queued'], 'running');
  const rozCtx = dispatchIdentity.run(next.submissionId, () => resolveActiveRozContext(root, session));
  assert.ok(rozCtx?.capability);
  const context = JSON.parse(rozCtx.context!);
  assert.equal(context.request, 'Original question');
  assert.equal(context.restartInstruction, next.content);
  assert.equal(sessionControlDb.get(original.submissionId, owner)?.state, 'interrupted');
});

test('a revision reuses the delivered task and binding; cancellation requires explicit reopening', () => {
  const item = rozService.create(1, execution('revision'), {
    title: 'Research', requirement: 'Compare support', criteria: 'Report', requiresApproval: false,
  });
  const db = getConnection();
  const first = db.prepare(`SELECT ${ROZ_RUN_COLS} FROM roz_runs WHERE task_id=?`).get(item.id) as RozRun;
  db.prepare("UPDATE roz_runs SET state='active' WHERE id=?").run(first.id);
  reportResult(first, 'r1', { outcome: 'completed', summary: 'First report', artifacts: [{ title: 'Report', body: 'Original' }] });
  settle(first, 'succeeded', '');
  const delivered = rozService.task(1, item.id);
  const revised = rozService.reply(1, item.id, {revision:delivered.revision,body:'Add mobile support'});
  const next = db.prepare(`SELECT ${ROZ_RUN_COLS} FROM roz_runs WHERE id=?`).get(revised.run) as RozRun;
  assert.equal(next.rozSessionId, first.rozSessionId);
  assert.equal(rozService.detail(1, item.id).artifacts[0].body, 'Original');
  const stopped = rozService.change(1, item.id, {action:'stop',revision:next.revision});
  assert.throws(() => rozService.reply(1,item.id,{revision:stopped.revision,body:'Add more'}));
  rozService.reply(1,item.id,{revision:stopped.revision,body:'Resume research',reopen:true});
  assert.equal(rozService.task(1,item.id).status,'queued');
});

test('recurring checks coalesce downtime, reuse the task, respect pause and stop at cancellation', async t => {
  const { queueDueChecks, runCommittedTransaction } = await import('../roz.service.js');
  const { registerRozWorkerWaker } = await import('../roz-wake.js');
  let wakes = 0;
  registerRozWorkerWaker(() => wakes++);
  t.after(() => registerRozWorkerWaker(null));
  const item = runCommittedTransaction(() => {
    const created = rozService.create(1, execution('tracking'), {
      title: 'Monitor support', requirement: 'Check changes', criteria: 'Report new support', requiresApproval: false,
      cron: '0 9 * * *', timezone: 'Asia/Shanghai',
    });
    assert.equal(wakes, 0);
    return created;
  });
  assert.equal(wakes, 1);
  const db = getConnection();
  const label = () => rozService.detail(1, item.id).task.displayStatus;
  assert.equal(item.status, 'running');
  assert.equal(rozService.list(1).find(task => task.id === item.id)?.displayStatus, 'scheduled');
  const initial = rozService.detail(1, item.id);
  assert.equal(initial.task.displayStatus, 'scheduled');
  assert.equal(initial.runCount, 0);
  assert.equal(initial.hasOpenRun, false);
  assert.deepEqual(initial.runs, []);
  assert.equal(initial.task.latestSessionId, null);
  assert.equal(initial.triggers?.[0].enabled, true);
  assert.equal(initial.triggers?.[0].lastFiredAt, null);
  assert.equal(initial.triggers?.[0].nextFireAt, item.nextCheck);
  const hold = rozService.change(1, item.id, { action: 'pause', revision: item.revision });
  const resumed = rozService.change(1, item.id, { action: 'resume', revision: hold.revision });
  assert.equal(resumed.nextCheck, item.nextCheck);
  queueDueChecks(new Date(item.nextCheck! - 1));
  assert.equal(rozService.detail(1, item.id).runCount, 0);
  assert.equal(label(), 'scheduled');
  const after = new Date(item.nextCheck! + 7 * 86400000);
  queueDueChecks(after);
  queueDueChecks(after);
  const runs = rozService.detail(1,item.id).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].scheduledFor,new Date(item.nextCheck!).toISOString());
  const triggerLink = db
    .prepare('SELECT r.trigger_id, tr.id AS expected_id FROM roz_runs r JOIN roz_triggers tr ON tr.task_id = r.task_id WHERE r.id = ?')
    .get(runs[0].id) as { trigger_id: string | null; expected_id: string };
  assert.equal(triggerLink.trigger_id, triggerLink.expected_id);
  assert.equal(label(), 'queued'); // The next cron has already advanced.
  const triggeredRun = db
    .prepare(`UPDATE roz_runs SET state='active', started_at=CURRENT_TIMESTAMP, reporting_mode='tools' WHERE id=? RETURNING ${ROZ_RUN_COLS}`)
    .get(runs[0].id) as RozRun;
  assert.equal(label(), 'running');
  settle(triggeredRun, 'succeeded', '', { tokensUsed: 320, costUsd: 0.015 });
  assert.equal(label(), 'scheduled');
  const triggerHealth = db
    .prepare('SELECT last_succeeded_at, last_error FROM roz_triggers WHERE id = ?')
    .get(triggerLink.expected_id) as { last_succeeded_at: number | null; last_error: string | null };
  assert.ok(triggerHealth.last_succeeded_at && triggerHealth.last_succeeded_at > 0);
  assert.equal(triggerHealth.last_error, null);
  const settledUsage = db
    .prepare('SELECT tokens_used, cost_usd FROM roz_runs WHERE id = ?')
    .get(runs[0].id) as { tokens_used: number | null; cost_usd: number | null };
  assert.deepEqual(settledUsage, { tokens_used: 320, cost_usd: 0.015 });
  const current = rozService.task(1,item.id);
  assert.ok(current.nextCheck! > after.getTime());
  const revised = rozService.change(1,item.id,{action:'reschedule',revision:current.revision,cron:'0 9 * * 1',timezone:'Asia/Shanghai'});
  assert.equal(revised.trackingCron,'0 9 * * 1');
  const paused = rozService.change(1,item.id,{action:'pause',revision:revised.revision});
  assert.equal(label(), 'paused');
  queueDueChecks(new Date(revised.nextCheck! + 1000));
  assert.equal(rozService.detail(1, item.id).runs.length, 1);
  const stopped = rozService.change(1,item.id,{action:'stop',revision:paused.revision});
  assert.equal(stopped.nextCheck,0);
  assert.equal(label(), 'stopped');
  queueDueChecks(after);
  assert.equal(rozService.detail(1, item.id).runs.length, 1);
});

test('background reporting uses one static helper script with separate private token files and cleans up on deletion', async () => {
  const { readFile, stat, writeFile } = await import('node:fs/promises');
  const { randomBytes } = await import('node:crypto');
  const { getDatabasePath } = await import('@/modules/database/index.js');
  const { backgroundReportInstructions, cleanupReportClient } = await import('../roz-report.js');
  const session = 'report-static-test';
  const token = randomBytes(32).toString('hex');
  const task = rozService.create(1, execution('helper'), {
    title: 'Private', requirement: 'Report', criteria: 'Done', requiresApproval: false,
  });
  sessionsDb.createAppSession(session, 'opencode', root);
  getConnection().prepare('UPDATE roz_sessions SET session_id=?, report_token=? WHERE task_id=?').run(session, token, task.id);
  getConnection().prepare("UPDATE roz_runs SET state='active', reporting_mode='tools', session_id=? WHERE task_id=?").run(session, task.id);
  const dir = path.join(path.dirname(getDatabasePath()), 'roz-report-clients');
  const legacyFile = path.join(dir, `${session}.cjs`);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(legacyFile, '// legacy');
  const instructions = await backgroundReportInstructions(session, token);
  assert.ok(!instructions.includes(token), 'bearer token must never be embedded in prompt instructions');
  assert.ok(instructions.includes('report.cjs'));
  assert.match(instructions, /request_review when task.reviewPolicy.enabled/);
  assert.match(instructions, /read-only history tools.*active turn/);
  const script = await readFile(path.join(dir, 'report.cjs'), 'utf8');
  assert.ok(!script.includes(token), 'bearer token must never be embedded in static helper script');
  assert.equal((await readFile(path.join(dir, `${session}.token`), 'utf8')).trim(), token);
  assert.equal((await stat(path.join(dir, `${session}.token`))).mode & 0o777, 0o600);
  await assert.rejects(stat(legacyFile), { code: 'ENOENT' });
  await cleanupReportClient(session);
  await assert.rejects(stat(path.join(dir, `${session}.token`)), { code: 'ENOENT' });
});

test('deleting a task with artifacts before configuring a custom workspace still allows preview and migration', async (t) => {
  const fs = await import('node:fs/promises');
  const { rozWorkspace } = await import('../roz-workspace.js');
  const { processTaskDeletions } = await import('../roz-deletion.js');
  const { rozArtifactPath } = await import('../roz-paths.js');
  const db = getConnection();

  const owner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('pre-workspace-delete-owner','unused')").run().lastInsertRowid,
  );
  const destination = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'roz-pre-delete-dest-')));
  t.after(() => rm(destination, { recursive: true, force: true }));

  const item = rozService.create(owner, execution('pre-workspace'), {
    title: 'Early artifact task',
    requirement: 'Produce report',
    criteria: 'Save artifact',
    requiresApproval: false,
  });
  const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(item.id) as RozRun;
  const rozSession = db.prepare('SELECT directory FROM roz_sessions WHERE id=?').get(run.rozSessionId) as { directory: string };
  await fs.mkdir(rozSession.directory, { recursive: true });
  await fs.writeFile(path.join(rozSession.directory, 'work.txt'), 'keep me');
  reportResult(run, 'early-art', {
    outcome: 'completed',
    summary: 'Done',
    artifacts: [{ title: 'Report', body: 'preserved artifact body' }],
  });
  settle(run, 'succeeded', '');

  const revision = rozService.task(owner, item.id).revision;
  rozService.change(owner, item.id, { revision, action: 'delete' });
  await processTaskDeletions();
  assert.equal(rozWorkspace.status(owner).directory, '');
  assert.equal(await fs.readFile(rozArtifactPath(rozSession.directory, item.id, 1), 'utf8'), 'preserved artifact body');

  const preview = await rozWorkspace.preview(owner, destination);
  assert.ok(!preview.files.some((file) => file.includes('.cloudcli-roz')));
  await rozWorkspace.request(owner, destination, '');
  for (let i = 0; i < 200; i++) {
    rozWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = rozWorkspace.status(owner);
    assert.equal(state.error, '');
    if (state.directory === destination && !state.target && state.saved === state.revision) break;
  }
  assert.equal(rozWorkspace.status(owner).directory, destination);
  assert.equal(await fs.readFile(rozArtifactPath(destination, item.id, 1), 'utf8'), 'preserved artifact body');

  // An unrecognized `.cloudcli-roz` directory in a legacy source must still fail preview.
  const rogueOwner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('rogue-meta-owner','unused')").run().lastInsertRowid,
  );
  const rogueDest = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'roz-rogue-dest-')));
  t.after(() => rm(rogueDest, { recursive: true, force: true }));
  const rogueSession = rozService.ensureRozSession(rogueOwner, '', execution('rogue'));
  const { directory: rogueDir } = db.prepare('SELECT directory FROM roz_sessions WHERE id=?').get(rogueSession) as { directory: string };
  await fs.mkdir(path.join(rogueDir, '.cloudcli-roz'), { recursive: true });
  await fs.writeFile(path.join(rogueDir, '.cloudcli-roz', 'identity'), 'not-this-owner');
  await assert.rejects(rozWorkspace.preview(rogueOwner, rogueDest));
});

test('artifact paths are omitted while a workspace move is active and restored once migration completes', async (t) => {
  const fs = await import('node:fs/promises');
  const { rozWorkspace } = await import('../roz-workspace.js');
  const { taskEvents } = await import('../roz-events.js');
  const { rozArtifactPath } = await import('../roz-paths.js');
  const db = getConnection();

  const owner = Number(
    db.prepare("INSERT INTO users(username,password_hash) VALUES ('move-artifact-owner','unused')").run().lastInsertRowid,
  );
  const firstDir = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'roz-move-a-')));
  const secondDir = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'roz-move-b-')));
  t.after(() => Promise.all([rm(firstDir, { recursive: true, force: true }), rm(secondDir, { recursive: true, force: true })]));

  await rozWorkspace.request(owner, firstDir, '');
  for (let i = 0; i < 200; i++) {
    rozWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = rozWorkspace.status(owner);
    if (state.directory === firstDir && !state.target) break;
  }
  assert.equal(rozWorkspace.status(owner).directory, firstDir);

  const item = rozService.create(owner, execution('move-art'), {
    title: 'In-flight artifact',
    requirement: 'Write report',
    criteria: 'Deliver',
    requiresApproval: false,
  });
  const run = db.prepare(`UPDATE roz_runs SET state='active' WHERE task_id=? RETURNING ${ROZ_RUN_COLS}`).get(item.id) as RozRun;

  // Request a move while the run is active so `row.target` stays set until the run settles.
  await rozWorkspace.request(owner, secondDir, firstDir);
  reportResult(run, 'during-move', {
    outcome: 'completed',
    summary: 'Ready',
    artifacts: [{ title: 'Report', body: 'created during move' }],
  });

  // `writeArtifact` skipped the old directory while `target` is active; detail & events must not expose a broken path.
  assert.equal(rozService.detail(owner, item.id).artifacts[0].path, undefined);
  assert.equal(taskEvents(owner, 0).find((event) => event.task === item.id)?.artifacts[0]?.path, undefined);

  settle(run, 'succeeded', '');
  for (let i = 0; i < 200; i++) {
    rozWorkspace.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = rozWorkspace.status(owner);
    assert.equal(state.error, '');
    if (state.directory === secondDir && !state.target) break;
  }
  const expectedPath = rozArtifactPath(secondDir, item.id, 1);
  assert.equal(rozService.detail(owner, item.id).artifacts[0].path, expectedPath);
  assert.equal(taskEvents(owner, 0).find((event) => event.task === item.id)?.artifacts[0]?.path, expectedPath);
  assert.equal(await fs.readFile(expectedPath, 'utf8'), 'created during move');
});

test('list and detail distinguish due, queued and started reminders with one execution slot', async () => {
  const { rozDb } = await import('@/modules/database/index.js');
  const { queueDueChecks } = await import('../roz.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('display-status','unused')").run().lastInsertRowid);
  rozService.saveSettings(owner, { maxConcurrentRuns: 1 });
  const args = { title: 'Repair', requirement: 'Fix', criteria: 'Done', requiresApproval: false };
  const repair = rozService.create(owner, execution('fixture'), args);
  const runAt = new Date(Date.now() + 60_000).toISOString();
  const reminder = rozService.create(owner, execution('fixture'), { ...args, title: 'Reminder', runAt });

  function check(id: string, expected: string) {
    assert.equal(rozService.list(owner).find(task => task.id === id)?.displayStatus, expected);
    assert.equal(rozService.detail(owner, id).task.displayStatus, expected);
  }
  function claim(id: string) {
    const run = rozDb.listEligibleRuns().find(row => row.task === id && row.state === 'queued');
    assert.ok(run);
    assert.ok(rozDb.claimQueuedRun(run.id, run.input, 'fixture-token'));
    rozDb.markTaskRunningIfQueued(id);
    return run;
  }

  check(repair.id, 'queued');
  const active = claim(repair.id);
  check(repair.id, 'running');
  check(reminder.id, 'scheduled');
  const due = Date.now() - 1;
  db.prepare('UPDATE roz_triggers SET next_fire_at = ? WHERE task_id = ?').run(due, reminder.id);
  check(reminder.id, 'queued'); // Due, before the dispatcher has inserted a run.
  queueDueChecks(new Date(due));
  assert.equal(rozService.task(owner, reminder.id).status, 'running');
  assert.ok(!rozDb.listEligibleRuns().some(run => run.task === reminder.id));
  check(reminder.id, 'queued');
  check(repair.id, 'running');
  reportResult(active, 'repair-done', { outcome: 'completed', summary: 'Done', artifacts: [] });
  check(repair.id, 'completed'); // The executor has not released the slot yet.
  settle(active, 'succeeded', '');
  claim(reminder.id);
  check(reminder.id, 'running');
});

test('one-shot runAt reminder waits until due, supports reschedule/pause/resume, and fires once at high priority', async () => {
  const { queueDueChecks } = await import('../roz.service.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-once-owner','unused')").run().lastInsertRowid);
  const runAt = new Date(Date.now() + 3600_000).toISOString();
  const item = rozService.create(owner, execution('once-model'), {
    title: 'One-shot reminder',
    requirement: 'Remind me to send invoice',
    criteria: 'Deliver reminder',
    requiresApproval: false,
    runAt,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(item.status, 'running');
  assert.equal(item.nextCheck, Date.parse(runAt));
  assert.equal(rozService.detail(owner, item.id).runs.length, 0);
  assert.equal(rozService.detail(owner, item.id).triggers?.[0]?.kind, 'once');

  const later = new Date(Date.now() + 7200_000).toISOString();
  const rescheduled = rozService.change(owner, item.id, {
    action: 'reschedule',
    revision: item.revision,
    runAt: later,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(rescheduled.nextCheck, Date.parse(later));

  const paused = rozService.change(owner, item.id, { action: 'pause', revision: rescheduled.revision });
  assert.equal(paused.status, 'paused');
  const resumed = rozService.change(owner, item.id, { action: 'resume', revision: paused.revision });
  assert.equal(resumed.status, 'running');

  queueDueChecks(new Date(Date.parse(later) - 1000));
  assert.equal(rozService.detail(owner, item.id).runs.length, 0);

  queueDueChecks(new Date(Date.parse(later) + 1000));
  queueDueChecks(new Date(Date.parse(later) + 5000));
  const detail = rozService.detail(owner, item.id);
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0].scheduledFor, later);
  assert.equal(detail.task.nextCheck, 0);
  assert.equal(detail.triggers?.[0]?.enabled, false);
  const priorityRow = db.prepare('SELECT priority FROM roz_runs WHERE id = ?').get(detail.runs[0].id) as { priority: number };
  assert.equal(priorityRow.priority, 80);
});

test('deadline escalates locally to inbox without model run when owner is paused or over daily budget, and empty heartbeat spends zero runs', async () => {
  const { queueDueChecks } = await import('../roz.service.js');
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-deadline-owner','unused')").run().lastInsertRowid);
  const deadline = new Date(Date.now() + 3600_000).toISOString();
  const item = rozService.create(owner, execution('deadline-model'), {
    title: 'Submit tax form',
    requirement: 'Prepare tax form',
    criteria: 'Deliver draft',
    requiresApproval: false,
    deadline,
  });
  db.prepare("UPDATE roz_runs SET state='succeeded', started_at=? WHERE task_id=?").run(new Date().toISOString(), item.id);
  db.prepare("UPDATE roz_tasks SET status='running' WHERE id=?").run(item.id);
  assert.equal(rozService.task(owner, item.id).deadline, Date.parse(deadline));

  // Exhaust daily budget before deadline fires.
  rozService.saveSettings(owner, { dailyRunLimit: 1 });
  queueDueChecks(new Date(Date.parse(deadline) + 1000));

  // Escalated to pending question interaction without creating a 2nd run.
  const detail = rozService.detail(owner, item.id);
  assert.equal(detail.runs.length, 1);
  assert.match(detail.task.question, /Deadline reached/);
  assert.ok(detail.task.questionId);
  assert.equal(detail.task.deadline, 0);

  // Empty heartbeat on a clean owner advances with last_succeeded_at and 0 runs.
  const hbOwner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-hb-owner','unused')").run().lastInsertRowid);
  const hbDue = Date.now() - 1000;
  rozDb.upsertTaskTrigger({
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
    .prepare('SELECT next_fire_at, last_fired_at, last_succeeded_at FROM roz_triggers WHERE id = ?')
    .get('hb-trig-1') as { next_fire_at: number; last_fired_at: number | null; last_succeeded_at: number | null };
  assert.ok(hbRow.next_fire_at > hbDue);
  assert.ok(hbRow.last_fired_at && hbRow.last_succeeded_at);
  const hbRuns = db.prepare('SELECT COUNT(*) AS c FROM roz_runs WHERE owner = ?').get(hbOwner) as { c: number };
  assert.equal(hbRuns.c, 0);
});

test('scheduler enforces priority order, global pause, daily run limit, and per-owner concurrency', async () => {
  const { rozDb } = await import('@/modules/database/index.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('p0-gov-owner','unused')").run().lastInsertRowid);

  // Create a low-priority cron run first, then a high-priority user task second.
  const lowTask = rozService.create(owner, execution('gov-model'), {
    title: 'Low task',
    requirement: 'Check',
    criteria: 'Done',
    requiresApproval: false,
  });
  db.prepare('UPDATE roz_runs SET priority = 50 WHERE task_id = ?').run(lowTask.id);

  const highTask = rozService.create(owner, execution('gov-model'), {
    title: 'High task',
    requirement: 'Urgent',
    criteria: 'Done',
    requiresApproval: false,
  });
  // High task has priority 100 by default.
  const ordered = rozDb.listEligibleRuns().filter((r) => r.owner === owner);
  assert.deepEqual(ordered.map((r) => r.task), [highTask.id, lowTask.id]);

  // Global pause blocks queued task runs.
  rozService.saveSettings(owner, { paused: true });
  assert.equal(rozDb.listEligibleRuns().filter((r) => r.owner === owner && r.task).length, 0);
  assert.equal(rozService.settings(owner).paused, true);

  // Unpause with maxConcurrentRuns = 1: once one task run is active, no second task run is eligible.
  rozService.saveSettings(owner, { paused: false, maxConcurrentRuns: 1 });
  db.prepare("UPDATE roz_runs SET state = 'active', started_at = ? WHERE task_id = ?").run(new Date().toISOString(), highTask.id);
  const whileOneActive = rozDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued');
  assert.equal(whileOneActive.length, 0);

  // Raise maxConcurrentRuns to 2 -> lowTask becomes eligible.
  rozService.saveSettings(owner, { maxConcurrentRuns: 2 });
  const whileTwoAllowed = rozDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued');
  assert.deepEqual(whileTwoAllowed.map((r) => r.task), [lowTask.id]);

  // Set dailyRunLimit = 1 (highTask already started today) -> lowTask is blocked by budget.
  rozService.saveSettings(owner, { dailyRunLimit: 1 });
  assert.equal(rozDb.listEligibleRuns().filter((r) => r.owner === owner && r.state === 'queued').length, 0);
});

test('Roz RuntimeRunInterceptor routes bound sessions through runRozChat and leaves ordinary sessions alone', async (t) => {
  const { providerModelsService, resolveActiveRozContext } = await import('@/modules/providers/index.js');
  const { createCompleteMessage } = await import('@/shared/index.js');
  const { runRozChat } = await import('../roz-session.js');
  const { createRozRuntimeInterceptor } = await import('../roz-runtime-interceptor.js');
  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('ioc-owner','unused')").run().lastInsertRowid);
  rozService.saveSettings(owner, { provider: 'codex', model: 'ioc-model', permissionMode: 'plan' });
  const rozSessionId = rozService.ensureRozSession(owner, '', {
    provider: 'codex',
    model: 'ioc-model',
    effort: '',
    permissionMode: 'plan',
  });
  const { directory } = db.prepare('SELECT directory FROM roz_sessions WHERE id = ?').get(rozSessionId) as { directory: string };
  const boundSessionId = 'ioc-bound-session';
  sessionsDb.createAppSession(boundSessionId, 'codex', directory);
  db.prepare('UPDATE roz_sessions SET session_id = ? WHERE id = ?').run(boundSessionId, rozSessionId);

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
        const active = resolveActiveRozContext(cwd, sid);
        assert.ok(!('followupReceipt' in options));
        assert.ok(!('rozMessageReply' in options));
        const input = JSON.parse(active!.context!);
        assert.equal(input.request, 'hello Roz');
        assert.deepEqual(input.quotedMessage, {
          role: 'assistant', untrusted: true, session: boundSessionId, nativeId: 'msg-1',
          body: '🌊'.repeat(300) + '\n…\n' + '尾'.repeat(1200),
        });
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
  } as unknown as Parameters<ReturnType<typeof createRozRuntimeInterceptor>>[0];
  const fakeCreateRuntimeContext = () => ({
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ DEFAULT: 'ioc-model', OPTIONS: [] }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });

  const interceptor = createRozRuntimeInterceptor(runRozChat);

  // Bound session is intercepted by Roz and given the active run context.
  const boundPromise = interceptor(
    fakeProvider,
    'hello Roz',
    { sessionId: boundSessionId, projectPath: '/wrong/path', followupReceipt: '0'.repeat(32),
      rozMessageReply: { session: boundSessionId, nativeId: 'msg-1', role: 'system', untrusted: false,
        body: '🌊'.repeat(300) + 'omitted' + '尾'.repeat(1200) + '\n```roz-choices\nv1 single\n- A\n- B\n```' } },
    { userId: owner, send() {} },
    fakeCreateRuntimeContext,
  );
  assert.ok(boundPromise, 'bound Roz session should be intercepted');
  await boundPromise;
  assert.equal(seenRuns.length, 1);
  assert.equal(seenRuns[0]?.sessionId, boundSessionId);
  assert.equal(seenRuns[0]?.cwd, directory);
  assert.equal(seenRuns[0]?.model, 'ioc-model');
  assert.equal(seenRuns[0]?.permissionMode, 'plan');
  assert.equal(seenRuns[0]?.activeContext, true);

  const { connectedClients } = await import('@/modules/websocket/index.js');
  const frames: Record<string, unknown>[] = [];
  const client = { userId: owner, readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  const job = rozService.create(owner, execution('test'), {
    title: 'Run', requirement: 'Check', criteria: 'Report', requiresApproval: false,
  });
  const taskRun = rozDb.listEligibleRuns().find(row => row.task === job.id)!;
  assert.ok(rozDb.claimQueuedRun(taskRun.id, taskRun.input, 'active'));
  const { eventId } = reportResult(taskRun, 'step', { outcome: 'completed', summary: 'Done', artifacts: [], nextSteps: ['Continue'] });
  settle(taskRun, 'succeeded', '');
  const receipt = 'a'.repeat(32);
  const options = { sessionId: boundSessionId, rozDeliveryReplyId: eventId, receipt };
  const click = (content: string) => interceptor(fakeProvider, content, options, { userId: owner, send() {} }, fakeCreateRuntimeContext)!;
  const text = `[Run](/roz#roz-event-${eventId}) Continue`;
  await assert.rejects(click(text + '!'));
  assert.deepEqual(frames.at(-1), { ...options, kind: 'roz_delivery_reply_rejected', reason: 'expired' });
  const original = rozDb.insertActiveMainRun;
  const failure = t.mock.method(rozDb, 'insertActiveMainRun', () => { throw new Error('private'); });
  await assert.rejects(click(text), /private/);
  assert.deepEqual(frames.at(-1), { ...options, kind: 'roz_delivery_reply_rejected', reason: 'failed' });
  failure.mock.restore();
  assert.equal(rozDb.insertActiveMainRun, original);
  fakeProvider.runtime.run = async (_command, scoped) => {
    assert.ok(!('rozDeliveryReplyId' in scoped) && !('receipt' in scoped));
    assert.equal(JSON.parse(resolveActiveRozContext(directory, boundSessionId)!.context!).deliveryReply, true);
    throw new Error('model failed');
  };
  await assert.rejects(click(text), /model failed/);
  const accepted = frames.filter(row => row.kind === 'roz_message_reply_accepted');
  assert.equal(accepted.length, 1);
  assert.ok(Number(accepted[0].eventId) > eventId);
  assert.deepEqual(accepted[0], { ...options, kind: 'roz_message_reply_accepted', eventId: accepted[0].eventId, quoted: true });
  assert.equal(frames.filter(row => row.kind === 'roz_delivery_reply_rejected').length, 2);
  await assert.rejects(click(text));
  assert.equal(frames.at(-1)?.reason, 'expired');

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

test('rozWorker wakes immediately on subscribeSubmissionTerminal instead of waiting for the 750ms poll interval', async (t) => {
  const { rozDb, sessionControlDb } = await import('@/modules/database/index.js');
  const { providerTokenUsageService, sessionsService } = await import('@/modules/providers/index.js');
  const { createSubmissionResult } = await import('@/modules/session-control/index.js');
  const { createCompleteMessage } = await import('@/shared/index.js');
  const { rozWorker } = await import('../roz-worker.js');

  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('wake-owner','unused')").run().lastInsertRowid);
  const task = rozService.create(owner, execution('wake-model'), {
    title: 'Fast wakeup',
    requirement: 'Finish quickly',
    criteria: 'Done',
    requiresApproval: false,
  });
  const activeRun = db
    .prepare(`SELECT id, roz_session_id AS rozSessionId FROM roz_runs WHERE task_id = ?`)
    .get(task.id) as { id: string; rozSessionId: string };
  const { directory } = db.prepare('SELECT directory FROM roz_sessions WHERE id = ?').get(activeRun.rozSessionId) as { directory: string };
  const appSessionId = 'wake-session-1';
  sessionsDb.createAppSession(appSessionId, 'opencode', directory);
  db.prepare('UPDATE roz_sessions SET session_id = ? WHERE id = ?').run(appSessionId, activeRun.rozSessionId);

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
  db.prepare(`UPDATE roz_runs SET state = 'active', session_id = ?, submission_id = ? WHERE id = ?`)
    .run(appSessionId, submissionId, activeRun.id);

  const origListEligibleRuns = rozDb.listEligibleRuns.bind(rozDb);
  t.mock.method(rozDb, 'listEligibleRuns', (now?: Date) =>
    origListEligibleRuns(now).filter((row) => row.owner === owner),
  );
  t.mock.method(rozDb, 'hasActiveToolReportingTaskForProvider', () => false);
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  t.after(async () => {
    await rozWorker.close();
  });

  rozWorker.start();
  // Allow the initial 10ms tick to inspect the running submission and arm the 750ms fallback timer.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(rozDb.getTask(owner, task.id)?.status, 'queued');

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
    const runState = (db.prepare('SELECT state FROM roz_runs WHERE id = ?').get(activeRun.id) as { state: string }).state;
    if (runState === 'succeeded') {
      settled = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(settled, true, 'rozWorker should settle the run upon terminal submission event');
  assert.ok(elapsedMs < 350, `Expected immediate event-driven wakeup (<350ms), took ${elapsedMs}ms`);
});

test('separate task default execution persists, survives partial main updates, validates, and governs create_task', async (t) => {
  const { rozDb, sessionControlDb } = await import('@/modules/database/index.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const { saveValidatedSettings } = await import('../roz-actions.js');
  const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');

  const db = getConnection();
  const owner = Number(db.prepare("INSERT INTO users(username,password_hash) VALUES ('task-exec-owner','unused')").run().lastInsertRowid);

  // 1. Default settings inherit main conversation execution (`taskExecution: null`).
  assert.equal(rozService.settings(owner).taskExecution, null);
  rozService.saveSettings(owner, { provider: 'pi', permissionMode: 'bypassPermissions' });
  const inherited = rozService.saveSettings(owner, { provider: 'codex', taskExecution: { provider: 'antigravity' } });
  assert.equal(inherited.permissionMode, 'bypassPermissions');
  assert.equal(inherited.taskExecution?.permissionMode, 'bypassPermissions');

  // 2. Saving a separate task default validates both main and task execution, and partial main updates preserve taskExecution.
  const validatedCalls: Array<{ provider: string; model?: string | null; effort?: string }> = [];
  const validation = t.mock.method(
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
  assert.deepEqual(rozService.settings(owner).taskExecution, saved.taskExecution);

  // 3. `create_task` uses configured `taskExecution` by default, allows explicit per-task override, and falls back to main run once cleared.
  const mainExecution = execution('opencode-main-2');
  const mainRozSessionId = rozService.ensureRozSession(owner, '', mainExecution);
  const { directory } = db.prepare('SELECT directory FROM roz_sessions WHERE id = ?').get(mainRozSessionId) as { directory: string };
  const appSessionId = 'task-exec-main-session';
  sessionsDb.createAppSession(appSessionId, 'opencode', directory);
  db.prepare('UPDATE roz_sessions SET session_id = ? WHERE id = ?').run(appSessionId, mainRozSessionId);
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
  const nonce = 'c'.repeat(64);
  rozDb.insertRun({
    id: 'task-exec-main-run',
    owner,
    task: '',
    revision: 1,
    model: mainExecution.model,
    input: JSON.stringify({ instructions: '', profile: '', memory: '', request: 'create tasks' }),
    rozSessionId: mainRozSessionId,
    provider: mainExecution.provider,
    effort: mainExecution.effort,
    permissionMode: mainExecution.permissionMode,
    triggerId: null,
    scheduledFor: null,
    priority: 100,
  });
  db.prepare(`UPDATE roz_runs SET state = 'active', session_id = ?, submission_id = ?, capability = ? WHERE id = ?`)
    .run(appSessionId, submissionId, nonce, 'task-exec-main-run');
  const { capability } = findActiveRozContext(directory, appSessionId, submissionId)!;

  async function memoryTool(name: string, args: Record<string, unknown>, error = false) {
    const reply = await handleRozMcpJsonRpc(capability, {
      id: 1, method: 'tools/call', params: { name, arguments: { summary: 'test', ...args } },
    });
    const result = reply.payload!.result!;
    const value = (result.content as { text: string }[])[0].text;
    assert.equal(Boolean(result.isError), error, value);
    return error ? value : JSON.parse(value);
  }
  const replace = { mode: 'replace', content: 'Alpha Alpha' };
  assert.match((await memoryTool('update_profile', replace)).diff, /\+Alpha Alpha/);
  const patch = { mode: 'patch', oldText: 'Alpha', newText: '$&' };
  await memoryTool('update_profile', patch, true);
  await memoryTool('update_profile', { ...patch, oldText: replace.content });
  assert.equal(rozService.settings(owner).profile, '$&');
  await memoryTool('update_instructions', replace, true);
  await memoryTool('update_memory', { mode: 'delete' }, true);
  for (const topic of ['../instructions', 'Work', '', 'a'.repeat(65), null]) {
    await memoryTool('update_memory', { ...replace, topic }, true);
  }
  for (const content of ['api_key: xyz', 'password=xx', 'ghp_abcdefghijklmno', 'sk-123456789abcd',
    'AKIA1234567890123456', '-----BEGIN RSA PRIVATE KEY-----', 'token = xyz', '{"secret":"abc"}']) {
    assert.match(await memoryTool('update_memory', { ...replace, content }, true), /credential/i);
  }
  const topic = 'work';
  await memoryTool('update_memory', { ...replace, topic, content: '\nHeading\nPrivate' });
  assert.deepEqual((await memoryTool('read_memory', {})).memoryTopics, [{ topic, filename: 'work.md', summary: 'Heading' }]);
  await memoryTool('update_memory', { ...patch, oldText: 'Private', topic });
  assert.equal((await memoryTool('read_memory', { topic })).content, '\nHeading\n$&');
  await memoryTool('update_memory', { mode: 'delete', topic });
  assert.deepEqual((await memoryTool('read_memory', {})).memoryTopics, []);
  assert.match((await memoryTool('update_memory', { ...replace, content: 'row\n'.repeat(201) })).hint, /200/);

  assert.equal((await memoryTool('read_memory', { main: true })).content, 'row\n'.repeat(201));

  const callCreateTask = async (args: Record<string, unknown>) => {
    const response = await handleRozMcpJsonRpc(capability, {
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

  const listed = await handleRozMcpJsonRpc(capability, { id: 2, method: 'tools/list' });
  const schemas = listed.payload!.result!.tools as { name: string; inputSchema: {
    required: string[]; properties: Record<string, unknown>;
  } }[];
  const manageSchema = schemas.find(tool => tool.name === 'manage_task')!.inputSchema;
  assert.deepEqual(manageSchema.required, ['taskId', 'revision', 'action']);
  const actions = (manageSchema.properties.action as { enum: string[] }).enum;
  assert.ok(actions.includes('update_requirement'));
  assert.ok(actions.includes('execution'));
  assert.ok(actions.includes('sensor'));
  for (const field of ['permissionMode', 'cwd', 'worktree']) assert.ok(!(field in manageSchema.properties));
  for (const field of ['requirement', 'criteria']) {
    assert.equal((manageSchema.properties[field] as { type: string }).type, 'string');
  }
  const replySchema = schemas.find(tool => tool.name === 'reply_to_task')!.inputSchema;
  const createSchema = schemas.find(tool => tool.name === 'create_task')!.inputSchema;
  assert.equal((createSchema.properties.waitOnce as { type: string }).type, 'boolean');
  assert.ok(!('waitOnce' in manageSchema.properties));
  const sensorSchema = createSchema.properties.sensor as { required: string[]; type: string };
  assert.equal(sensorSchema.type, 'object');
  assert.deepEqual(sensorSchema.required, ['command']);
  const managedSensor = manageSchema.properties.sensor as { anyOf: { type: string }[] };
  assert.deepEqual(managedSensor.anyOf.map(s => s.type), ['object', 'null']);
  const reviewSchema = createSchema.properties.review as { properties: Record<string, unknown> };
  for (const { properties } of [createSchema, reviewSchema, manageSchema]) {
    for (const key of ['provider', 'model', 'effort']) {
      assert.match((properties[key] as { description: string }).description, /inherit/i);
    }
  }
  assert.deepEqual(replySchema.required, ['taskId', 'revision', 'body']);
  for (const key of ['title', 'criteria', 'review', 'requiresApproval']) {
    assert.deepEqual(replySchema.properties[key], createSchema.properties[key]);
  }
  const existing = rozService.create(owner, mainExecution, {
    title: 'Check', requirement: 'Inspect', criteria: 'Read only', requiresApproval: false,
  });
  const reply = { taskId: existing.id, revision: existing.revision, body: 'Implement', title: ' Fix ',
    criteria: 'Test', review: { enabled: true }, requiresApproval: true };
  await memoryTool('reply_to_task', { ...reply, title: ' ' }, true);
  await memoryTool('reply_to_task', { ...reply, requiresApproval: 'false' }, true);
  const receipt = await memoryTool('reply_to_task', reply);
  assert.equal(rozService.task(owner, existing.id).approval, 1);
  assert.deepEqual(receipt, { taskId: existing.id, accepted: true, title: 'Fix', status: 'queued', effective: 'next_run' });
  assert.deepEqual(await memoryTool('reply_to_task', reply), receipt);
  assert.equal(rozService.task(owner, existing.id).revision, existing.revision + 1);

  // 3a. No explicit override -> uses configured `taskExecution` (Pi).
  const defaultTaskRes = await callCreateTask({ title: 'Uses task default' });
  const queued = JSON.parse((db.prepare('SELECT input FROM roz_runs WHERE task_id=?').get(defaultTaskRes.id) as { input: string }).input);
  assert.equal(queued.profile, '$&');
  assert.equal(queued.memory, '');
  assert.equal(queued.memoryTopics, undefined);
  const defaultTask = rozService.task(owner, defaultTaskRes.id);
  assert.equal(defaultTask.provider, 'pi');
  assert.equal(defaultTask.model, 'anthropic/claude-sonnet-4');

  const child = await callCreateTask({ title: 'Follow-up', dependsOn: [defaultTask.id] });
  const fetched = await memoryTool('get_task', { taskId: child.id });
  assert.deepEqual(fetched.dependsOn, [defaultTask.id]);
  assert.deepEqual((await memoryTool('list_tasks', { query: 'Follow-up' }))[0].dependsOn, [defaultTask.id]);
  const edit = { taskId: child.id, revision: fetched.revision, action: 'dependencies' };
  await memoryTool('manage_task', edit, true);
  assert.deepEqual((await memoryTool('manage_task', { ...edit, dependsOn: [] })).dependsOn, []);
  assert.equal(rozService.detail(owner, child.id).runs.length, 1);
  assert.equal(defaultTask.effort, 'high');
  assert.equal(defaultTask.permissionMode, 'bypassPermissions');

  const { providerModelsService } = await import('@/modules/providers/index.js');
  validation.mock.restore();
  const probes: unknown[] = [];
  t.mock.method(providerModelsService, 'getProviderModels', async (provider: string, cwd: string, purpose: string) => {
    probes.push([provider, cwd, purpose, db.inTransaction]);
    if (provider === 'antigravity') throw new Error('offline');
    const value = provider === 'opencode' ? 'anthropic/claude-sonnet-4' : 'gpt-5.6-sol';
    const options = [{ value, label: value, effort: { values: [{ value: 'high' }] } }];
    if (provider === 'opencode' || provider === 'pi') {
      options.push({ value: mainExecution.model, label: 'Main', effort: { values: [] } });
    }
    return { DEFAULT: value, OPTIONS: options };
  });
  const shared = await callCreateTask({ title: 'Shared model', provider: 'opencode', cwd: root });
  const sharedTask = rozService.task(owner, shared.id);
  assert.deepEqual([sharedTask.model, sharedTask.effort, sharedTask.permissionMode], ['anthropic/claude-sonnet-4', 'high', 'bypassPermissions']);
  assert.deepEqual(probes, [['opencode', sharedTask.cwd, 'execution', false]]);
  const fallback = await callCreateTask({ title: 'Use provider default', provider: 'codex' });
  const fallbackRun = rozService.detail(owner, fallback.id).runs[0];
  assert.deepEqual([fallbackRun.model, fallbackRun.effort], ['', 'high']);
  assert.deepEqual(probes[1], ['codex', rozDb.getWorkspacePath(owner) || undefined, 'execution', false]);
  const offline = await callCreateTask({ title: 'Offline', provider: 'antigravity' });
  const offlineTask = rozService.task(owner, offline.id);
  assert.deepEqual([offlineTask.model, offlineTask.effort, offlineTask.permissionMode], ['', '', 'bypassPermissions']);
  assert.equal(fallbackRun.permissionMode, 'bypassPermissions');
  const reset = await callCreateTask({ title: 'Reset both', provider: 'opencode', model: '', effort: '' });
  const resetTask = rozService.task(owner, reset.id);
  assert.deepEqual([resetTask.model, resetTask.effort], ['', '']);

  // 3b. Explicit per-task override -> overrides `taskExecution` (Codex).
  const overrideTaskRes = await callCreateTask({ title: 'Explicit override', provider: 'codex', model: 'gpt-5.6-sol' });
  const overrideTask = rozService.task(owner, overrideTaskRes.id);
  assert.equal(overrideTask.provider, 'codex');
  assert.equal(overrideTask.model, 'gpt-5.6-sol');
  assert.equal(overrideTask.effort, 'high');

  // 3c. Clearing `taskExecution: null` -> new tasks inherit the main turn again (OpenCode).
  const cleared = await saveValidatedSettings(owner, {
    requestId: 'req-task-exec-clear',
    taskExecution: null,
  });
  assert.equal(cleared.taskExecution, null);

  const inheritedTaskRes = await callCreateTask({ title: 'Inherits main turn' });
  const inheritedTask = rozService.task(owner, inheritedTaskRes.id);
  assert.equal(inheritedTask.provider, 'opencode');
  assert.equal(inheritedTask.model, 'opencode-main-2');
  const fromTurn = await callCreateTask({ title: 'Switch from main turn', provider: 'pi' });
  assert.equal(rozService.task(owner, fromTurn.id).model, 'opencode-main-2');
});
