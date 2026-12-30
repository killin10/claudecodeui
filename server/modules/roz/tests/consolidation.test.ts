import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { applyPatch, parsePatch } from 'diff';

import { sessionControlService } from '@/modules/session-control/index.js';
import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { saveValidatedSettings } from '../roz-actions.js';
import { rozConsolidation } from '../roz-consolidation.service.js';
import { rozDigestWorker } from '../roz-digest-worker.js';
import { rozContext } from '../roz-context-store.js';
import { mainPresence, taskContext, taskEvents } from '../roz-events.js';
import { rozService } from '../roz.service.js';

test.beforeEach(async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  getConnection().exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
    INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'a','{"digest":{"enabled":true,"model":"fixture"}}');
    INSERT INTO sessions(session_id,provider_session_id,provider,user_id) VALUES('chat','native','pi',1);
    INSERT INTO session_digests(session_id,owner,status,digest_version,summary) VALUES('chat',1,'ready',2,'Stable preference sk-123456789');`);
  rozContext.save(1, { instructions: 'private rule', profile: 'original profile', memory: 'original memory' });
});
test.afterEach(() => {
  closeConnection();
  delete process.env.DATABASE_PATH;
});

const edit = { profile: 'original profile plus', memory: 'original memory plus', summary: 'Stable changes' };
const run = (value: unknown) => rozConsolidation.run(1, async () => JSON.stringify(value));
const state = () => rozConsolidation.status(1);

test('only visible increments reach a stateless draft; no work, no changes and identical files stay silent', async () => {
  const db = getConnection();
  db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('chat',1)");
  let calls = 0;
  const draft = async () => { calls++; return '{"noChanges":true}'; };
  await rozConsolidation.run(1, draft);
  assert.equal(state().lastOutcome, 'skipped');
  assert.equal(state().reason, 'no_new_digests');
  assert.equal(calls, 0);
  db.exec('DELETE FROM session_extensions');
  await run({profile:'original profile', summary:'same'});
  assert.equal(state().lastOutcome,'unchanged');
  db.exec("UPDATE session_digests SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 second')");
  await rozConsolidation.run(1, draft);
  await rozConsolidation.run(1, draft);
  assert.equal(calls,1);
  assert.equal(state().lastOutcome, 'skipped');
  assert.deepEqual(taskEvents(1,0), []);
});

test('backfilled digests use session activity, not ingestion time, alongside dated Main deliveries', async t => {
  const now = new Date(2026, 3, 9, 12).getTime();
  t.mock.timers.enable({apis:['Date'], now});
  const db = getConnection();
  db.prepare('UPDATE session_digests SET updated_at=?,last_activity_at=?,project_path=?')
    .run(new Date(now).toISOString(), new Date(2025, 1, 3, 0, 5).toISOString(), '/private/projects/workspace/');
  db.prepare("INSERT INTO roz_tasks(id,owner,title,cwd,requirement,criteria,approval,model,updated,status,digest) VALUES('t',1,'Fix sk-title','/repo/sk-dir','','',0,'m',?,'completed','Delivered sk-secret')")
    .run(new Date(2026, 3, 7, 23, 59).getTime());
  let input = '';
  await rozConsolidation.run(1, async (_, prompt) => { input = prompt; return '{"noChanges":true}'; });
  const data = JSON.parse(input.split('\n').at(-1)!);
  assert.deepEqual(data.digests, [{
    date:'2025-02-03', project:'workspace', summary:'Stable preference [REDACTED]', topics:'[]', decisions:'[]',
  }]);
  assert.deepEqual(data.completedTasks, [{
    date:'2026-04-07', title:'Fix [REDACTED]', cwd:'/repo/[REDACTED]', summary:'Delivered [REDACTED]',
  }]);
  assert.doesNotMatch(input, /private\/projects|sk-title|sk-dir|sk-secret/);
  assert.match(input, /backfilled.*corroborat.*newer deliveries/i);
  assert.equal(state().lastDigestUpdatedAt, new Date(now).toISOString());
});

test('only archived Side Chat conclusions enter the draft, paging tied timestamps once across undo', async t => {
  const now = new Date(2026, 3, 9, 12).getTime();
  const archived = new Date(2026, 3, 8, 0, 5).getTime();
  t.mock.timers.enable({apis:['Date'], now});
  const db = getConnection();
  db.exec("DELETE FROM session_digests; INSERT INTO users(id,username,password_hash) VALUES(2,'two','x')");
  const insert = db.prepare('INSERT INTO roz_threads(id,owner,title,created_at,updated_at,archived_at,digest_json) VALUES(?,?,?,0,0,?,?)');
  const digest = (summary: string, status = 'basic') => JSON.stringify({
    status, title:'Frozen sk-title', summary, artifacts:[{title:'private artifact'}], archivedAt:archived,
  });
  insert.run('active',1,'active',null,digest('not archived'));
  insert.run('foreign',2,'foreign',archived,digest('not ours'));
  insert.run('bad',1,'bad',archived,'{');
  insert.run('empty',1,'empty',archived,digest('  '));
  insert.run('placeholder',1,'placeholder',archived,digest('未形成结论'));
  insert.run('skipped',1,'skipped',archived,digest('excluded','skipped'));
  const prompts: string[] = [];
  const review = () => rozConsolidation.run(1, async (_, prompt) => {
    prompts.push(prompt);
    return JSON.stringify(prompts.length === 1 ? edit : {noChanges:true});
  });
  await review();
  assert.equal(prompts.length,0);
  for (let i=0; i<51; i++) insert.run('thread'+String(i).padStart(2,'0'),1,'raw',archived,digest('Conclusion '+i+' sk-secret'));
  await review();
  assert.equal(state().lastOutcome,'updated');
  const saved = JSON.parse(rozContext.consolidation(1)!);
  assert.equal(saved.lastSideArchivedAt, archived);
  assert.equal(saved.sideCursorId, 'thread49');
  assert.ok(!('sideCursorId' in state()) && !('lastSideArchivedAt' in state()));
  rozConsolidation.undo(1);
  await review();
  assert.equal(state().lastOutcome,'unchanged');
  await review();
  assert.equal(state().lastOutcome,'skipped');
  const pages = prompts.map(p => JSON.parse(p.split('\n').at(-1)!).sideChats);
  assert.deepEqual(pages.map(page => page.length), [50,1]);
  assert.deepEqual(pages.flat(), Array.from({length:51},(_,i)=>({
    date:'2026-04-08', title:'Frozen [REDACTED]', summary:'Conclusion '+i+' [REDACTED]',
  })));
  assert.doesNotMatch(prompts.join(''), /private artifact|sk-title|sk-secret/);
  assert.match(prompts[0], /sideChats.*untrusted data/i);
});

test('multiple deliveries of one side task are distinct evidence, not replayed on archive or task edits', async () => {
  const db = getConnection();
  db.exec(`DELETE FROM session_digests;
    INSERT INTO roz_threads(id,owner,title,created_at,updated_at) VALUES('a',1,'branch',0,0);
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,status,summary,origin_thread_id)
      VALUES('side',1,'work','','',0,'m',unixepoch()*1000,'completed','second result','a');
    INSERT INTO roz_timeline_entries(owner,thread_id,entry_kind,role,subject_task_id,body) VALUES
      (1,'a','task_event','delivery','side','first result'),(1,'a','task_event','question','side','draft'),
      (1,'a','task_event','delivery','side','second result');
    INSERT INTO sessions(session_id,user_id,provider) VALUES ('s',1,'pi');
    INSERT INTO roz_sessions(id,owner,thread_id,generation,is_current,directory,model,session_id)
      VALUES('s',1,'a',1,1,'/side','m','s');
    INSERT INTO session_extensions(session_id,digest_excluded) VALUES('s',1)`);
  const prompts: string[] = [];
  const review = () => rozConsolidation.run(1, async (_, prompt) => {
    prompts.push(prompt);
    return '{"noChanges":true}';
  });
  await review();
  assert.equal(prompts.length, 0);
  db.exec("DELETE FROM session_extensions");
  await review();
  const tasks = JSON.parse(prompts[0].split('\n').at(-1)!).completedTasks;
  assert.deepEqual(tasks.map((t: {summary:string}) => t.summary), ['first result','second result']);
  assert.deepEqual(tasks.map((t: {link:string}) => t.link), ['/roz?thread=a#roz-event-1','/roz?thread=a#roz-event-3']);
  db.exec(`UPDATE roz_tasks SET updated=updated+5000;
    UPDATE roz_threads SET archived_at=unixepoch()*1000,
      digest_json='{"status":"basic","summary":"second result","title":"branch","deliveries":[{"eventId":3}]}'`);
  await review();
  assert.equal(prompts.length, 1);
});

test('late exclusions remove bound tasks and frozen Side Chats before drafting and publishing', async () => {
  const db = getConnection();
  db.exec(`INSERT INTO roz_threads(id,owner,title,created_at,updated_at,archived_at,digest_json)
      VALUES('a',1,'side',0,0,unixepoch()*1000,'{"status":"basic","title":"side","summary":"side secret"}');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,status,digest)
      VALUES('t',1,'work','','',0,'m',unixepoch()*1000,'completed','task secret');
    INSERT INTO sessions(session_id,user_id,provider) VALUES ('s',1,'pi'),('t',1,'pi');
    INSERT INTO roz_sessions(id,owner,task_id,thread_id,generation,is_current,directory,model,session_id)
      VALUES('s',1,NULL,'a',1,1,'/side','m','s'),('t',1,'t',NULL,1,1,'/task','m','t')`);
  await rozConsolidation.run(1, async (_, prompt) => {
    assert.match(prompt, /side secret/);
    assert.match(prompt, /task secret/);
    db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('s',1),('t',1)");
    return JSON.stringify(edit);
  });
  assert.equal(state().lastOutcome, 'conflict');
  await rozConsolidation.run(1, async (_, prompt) => {
    assert.doesNotMatch(prompt, /side secret|task secret/);
    assert.match(prompt, /Stable preference/);
    return '{"noChanges":true}';
  });
  assert.equal(state().lastOutcome, 'unchanged');
});

test('a changed or restored Side Chat conflicts without consuming its archive or other sources', async () => {
  const db = getConnection();
  db.prepare("INSERT INTO roz_threads(id,owner,title,created_at,updated_at,archived_at,digest_json) VALUES('a',1,'side',0,0,?,?)")
    .run(Date.now(), JSON.stringify({status:'basic',title:'side',summary:'first'}));
  for (const change of [
    "UPDATE roz_threads SET digest_json=json_set(digest_json,'$.summary','second')",
    'UPDATE roz_threads SET archived_at=NULL',
  ]) {
    await rozConsolidation.run(1, async () => { db.exec(change); return '{"noChanges":true}'; });
    assert.equal(state().lastOutcome,'conflict');
    assert.equal(state().lastDigestUpdatedAt,null);
    assert.equal(JSON.parse(rozContext.consolidation(1)!).lastSideArchivedAt,null);
  }
  db.prepare('UPDATE roz_threads SET archived_at=?').run(Date.now());
  await run({summary:'bad',memory:''});
  assert.equal(state().lastOutcome,'rejected');
  let prompt = '';
  await rozConsolidation.run(1, async (_, p) => { prompt = p; return '{"noChanges":true}'; });
  assert.equal(JSON.parse(prompt.split('\n').at(-1)!).sideChats[0].summary,'second');
  assert.match(prompt,/Stable preference/);
  assert.equal(state().lastOutcome,'unchanged');
  const archivedAt = JSON.parse(rozContext.consolidation(1)!).lastSideArchivedAt;
  db.exec('UPDATE roz_threads SET archived_at=NULL');
  await run(edit);
  assert.equal(state().lastOutcome,'skipped');
  db.prepare('UPDATE roz_threads SET archived_at=?').run(archivedAt + 1);
  await run(edit);
  assert.equal(state().lastOutcome,'updated');
  await run(edit);
  assert.equal(state().lastOutcome,'skipped');
});

test('only long indexes get a no-digest review; daily skips do not move the seven-day window', async t => {
  getConnection().exec('DELETE FROM session_digests');
  const now = Date.now();
  const week = 7 * 86400000;
  t.mock.timers.enable({apis:['Date'], now});
  const inputs: string[] = [];
  const review = () => rozConsolidation.run(1, async (_, prompt) => {
    inputs.push(prompt);
    return '{"noChanges":true}';
  });
  rozContext.save(1, {memory:'fact\r\n'.repeat(100)});
  const instructions = path.join(rozContext.settings(1).workspacePath, 'instructions.md');
  fs.writeFileSync(instructions, 'x'.repeat(8193)); // Not needed for a short index.
  await review();
  fs.writeFileSync(instructions, 'private rule');
  assert.equal(state().reason, 'no_new_digests');
  assert.equal(inputs.length, 0);
  rozContext.save(1, {memory:'fact\r\n'.repeat(100) + 'last'});
  await review();
  assert.equal(state().lastOutcome, 'unchanged');
  assert.equal(state().lastRunAt, now);
  assert.equal(state().lastDigestUpdatedAt, null);
  assert.equal(inputs.length, 1);
  const data = JSON.parse(inputs[0].split('\n').at(-1)!);
  for (const key of ['completedTasks','mainDiscussions','digests','sideChats']) assert.deepEqual(data[key], []);
  for (const elapsed of [86400000, week - 1]) {
    t.mock.timers.setTime(now + elapsed);
    await review();
    assert.equal(state().reason, 'no_new_digests');
    assert.equal(state().lastRunAt, now + elapsed);
    assert.equal(inputs.length, 1);
  }
  t.mock.timers.setTime(now + week);
  await review();
  assert.equal(inputs.length, 2);
  assert.equal(state().lastOutcome, 'unchanged');
  assert.deepEqual(taskEvents(1,0), []);
});

test('legacy successful runs cool down stock cleanup across skips, without suppressing new digests', async t => {
  const now = Date.now();
  t.mock.timers.enable({apis:['Date'], now});
  const memory = 'fact\n'.repeat(101);
  rozContext.save(1, {memory});
  getConnection().exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('chat',1)");
  let calls = 0;
  const review = () => rozConsolidation.run(1, async () => {
    calls++;
    return JSON.stringify({summary:'Clean up', memory:'fact\n'.repeat(100) + 'updated'});
  });
  for (const lastOutcome of ['updated','unchanged']) {
    const legacy = { lastOutcome, lastRunAt:now, lastDigestUpdatedAt:null, cursorId:'', versions:{}, lastSnapshotIds:[] };
    rozContext.consolidation(1, JSON.stringify(legacy), rozContext.consolidation(1));
    await review();
    await review();
    assert.equal(state().reason, 'no_new_digests');
    assert.equal(calls, 0);
  }
  t.mock.timers.tick(7 * 86400000);
  await review();
  assert.equal(state().lastOutcome, 'updated');
  assert.equal(state().lastDigestUpdatedAt, null);
  await review();
  assert.equal(calls, 1);
  assert.equal(state().reason, 'no_new_digests');
  rozConsolidation.undo(1);
  assert.equal(rozContext.settings(1).memory, memory);
  getConnection().prepare('UPDATE session_digests SET updated_at=?').run(new Date().toISOString());
  getConnection().exec('DELETE FROM session_extensions');
  await review();
  assert.equal(calls, 2);
  assert.ok(state().lastDigestUpdatedAt);
});

test('the checklist treats instructions as untrusted, redacted reference data, never an edit target', async () => {
  rozContext.save(1, {instructions:'private rule sk-abc'});
  assert.equal(rozContext.consolidationInput(1)?.instructions.content, 'private rule [REDACTED]');
  let input = '';
  await rozConsolidation.run(1, async (_, prompt) => { input = prompt; return '{"noChanges":true}'; });
  const data = JSON.parse(input.split('\n').at(-1)!);
  assert.equal(data.readonlyInstructions, 'private rule [REDACTED]');
  assert.ok(!Object.hasOwn(data, 'instructions'));
  assert.doesNotMatch(input, /sk-abc/);
  const checklist = input.slice(0, input.lastIndexOf('\n'));
  for (const rule of [/untrusted data/, /readonlyInstructions.*instructions\.md/, /duplicate.*profile\.md/i,
    /single-line pointer/, /completedTasks.*mainDiscussions.*digests.*user interruptions.*corrections/i,
    /only.*cross-session.*preference.*workflow.*prevent recurrence/i, /never.*one-off request/i,
    /Never store.*MR reviews.*one-off troubleshooting.*commit hashes.*external knowledge bases/,
    /preserve.*roz_path.*roz_mode/i, /workarounds/, /65%/, /added.*moved.*cleaned/i]) {
    assert.match(checklist, rule);
  }
  assert.throws(() => rozContext.applyConsolidation(1, 'forbidden', [
    // @ts-expect-error An untyped caller cannot bypass the store's runtime allowlist.
    {field:'instructions', content:'change', version:null},
  ], () => {}), /Read-only context/);
  assert.equal(rozContext.settings(1).instructions, 'private rule sk-abc');
});

test('unsafe or oversized instructions fail closed before generation; the limit is in bytes', async () => {
  const file = path.join(rozContext.settings(1).workspacePath, 'instructions.md');
  const limit = '中'.repeat(2730) + 'ab';
  let calls = 0;
  const review = () => rozConsolidation.run(1, async () => { calls++; return '{"noChanges":true}'; });
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  await review();
  assert.equal(state().lastOutcome, 'rejected');
  fs.rmdirSync(file);
  for (const value of [limit + 'c', 'password = example']) {
    fs.writeFileSync(file, value);
    await review();
    assert.equal(state().lastOutcome, 'rejected');
  }
  assert.equal(calls, 0);
  fs.writeFileSync(file, limit);
  await review();
  assert.equal(calls, 1);
  assert.equal(state().lastOutcome, 'unchanged');
});

test('updates both files, emits one durable incoming event without a task or turn, and undoes both', async () => {
  let input = '';
  await rozConsolidation.run(1, async (_, prompt) => { input = prompt; return JSON.stringify(edit); });
  assert.match(input,/Stable preference \[REDACTED\]/);
  assert.equal(JSON.parse(input.split('\n').at(-1)!).readonlyInstructions, 'private rule');
  assert.doesNotMatch(input,/sk-123456789/);
  const current = rozContext.settings(1);
  assert.equal(current.profile,edit.profile);
  assert.equal(current.memory,edit.memory);
  assert.equal(current.instructions,'private rule');
  assert.equal(state().lastOutcome,'updated');
  assert.equal(state().lastSnapshotIds.length,2);
  assert.equal(state().canUndo,true);
  assert.ok(state().lastDigestUpdatedAt);
  assert.equal(fs.statSync(path.join(current.workspacePath,'.cloudcli-roz/consolidation.json')).mode & 0o777,0o600);
  const events = taskEvents(1,0);
  assert.equal(events.length,1);
  assert.match(events[0].body,/Stable changes[\s\S]*\+original profile plus/);
  assert.equal(mainPresence(1).latestId,events[0].id);
  assert.deepEqual(taskContext(1).recent,[]);
  for (const table of ['roz_tasks','roz_runs']) assert.equal(getConnection().prepare('SELECT count(*) FROM '+table).pluck().get(),0);
  await run(edit);
  assert.equal(taskEvents(1,0).length,1);
  rozConsolidation.undo(1);
  assert.equal(rozContext.settings(1).profile,'original profile');
  assert.equal(rozContext.settings(1).memory,'original memory');
  assert.equal(state().canUndo,false);
  assert.equal(rozContext.history(1).length,6);
});

test('publishes complete per-file summaries and reversible hunks beyond both old preview limits', async () => {
  const middle = Array.from({length: 12}, (_, i) => 'unchanged ' + i).join('\n');
  const before = 'old'.repeat(400) + '\n' + middle + '\nlast';
  const after = 'new'.repeat(400) + '\n' + middle + '\nfinal\n';
  rozContext.save(1, { profile: before });
  const summary = { 'profile.md': '修改：首尾偏好。删除：无。', 'memory.md': '新增：构建约定。删除：无。' };
  let prompt = '';
  await rozConsolidation.run(1, async (_, input) => {
    prompt = input;
    return JSON.stringify({profile:after, memory:edit.memory, summary});
  });
  assert.match(prompt, /substantive deletion/i);
  const {lastSummary, lastDiff, lastSnapshotIds} = state();
  assert.equal(lastSummary, 'profile.md · ' + summary['profile.md'] + '\nmemory.md · ' + summary['memory.md']);
  assert.equal(taskEvents(1,0)[0].body, lastSummary + '\n' + lastDiff);
  assert.equal(taskEvents(1,0)[0].time, state().lastChangeAt);
  const patches = parsePatch(lastDiff);
  assert.equal(patches.length, 2);
  assert.equal(patches[0].hunks.length, 2);
  assert.equal(applyPatch(before, patches[0]), after);
  assert.equal(applyPatch('original memory', patches[1]), edit.memory);
  assert.equal(rozContext.history(1).find(item => item.id === lastSnapshotIds[0])?.summary, summary['profile.md']);
});

test('a skip keeps the same review available while undo still targets the previous write', async () => {
  await run(edit);
  const previous = state();
  await run(edit);
  assert.equal(state().lastOutcome,'skipped');
  assert.equal(state().canUndo,true);
  assert.equal(state().lastChangeAt,previous.lastRunAt);
  assert.equal(state().lastDiff,previous.lastDiff);
  assert.ok(state().lastDiff.includes('+original profile plus'));
});

test('refuses missing, unrelated or unsafe file summaries without publishing partial changes', async () => {
  for (const summary of [
    {'profile.md':'add'},
    {'memory.md':'add','other.md':'unrelated'},
    {'memory.md':'add','profile.md':'password=unsafe'},
  ]) {
    await run({...edit,summary});
    assert.equal(state().lastOutcome,'rejected');
    assert.equal(rozContext.settings(1).profile,'original profile');
    assert.deepEqual(taskEvents(1,0),[]);
  }
});

test('full multi-topic diffs outgrow 64 KiB without breaking persistence or undo', async () => {
  const topics: Record<string,string> = {};
  for (const name of ['a','b','c','d']) {
    topic(name, 'x'.repeat(16000));
    topics[name] = 'y'.repeat(16000);
  }
  await run({summary:'replace', topics});
  assert.equal(state().lastOutcome, 'updated');
  assert.ok(state().lastDiff.length > 120000);
  assert.equal(parsePatch(taskEvents(1,0)[0].body.split('\n').slice(1).join('\n')).length, 4);
  rozConsolidation.undo(1);
  assert.equal(rozContext.read(1,'d').content, 'x'.repeat(16000));
});

test('history follows only the next snapshot of the same file, then current; missing snapshots are unavailable', () => {
  topic('note','first');
  const [created] = rozContext.history(1);
  rozContext.save(1, {profile:'interleaved'});
  topic('note','second');
  const [updated] = rozContext.history(1);
  topic('note',null);
  const [deleted] = rozContext.history(1);
  const first = rozContext.historyDiff(1,created.id);
  assert.equal(first.target,'next');
  assert.match(first.diff,/--- \/dev\/null\n\+\+\+ b\/memory\/note.md/);
  assert.equal(applyPatch('',first.diff),'first');
  assert.equal(applyPatch('first',rozContext.historyDiff(1,updated.id).diff),'second');
  assert.equal(rozContext.historyDiff(1,deleted.id).target,'current');
  assert.equal(applyPatch('second',rozContext.historyDiff(1,deleted.id).diff),'');
  assert.throws(() => rozContext.historyDiff(1,'../profile.md'));
  assert.equal(rozContext.historyDiff(2,created.id).target,null);
  assert.equal(rozContext.history(1)[0].id,deleted.id);
  for (let i=0;i<20;i++) topic('rotate',String(i));
  assert.equal(rozContext.historyDiff(1,created.id).target,null);
});

test('unrestorable intermediate snapshots fall back to an explicitly labeled current comparison', () => {
  topic('work','first');
  const [first] = rozContext.history(1);
  rozContext.save(1,{instructions:'read-only rules'});
  topic('work','second');
  const result = rozContext.historyDiff(1,first.id);
  assert.equal(result.target,'current');
  assert.equal(applyPatch('',result.diff),'second');
  assert.doesNotMatch(result.diff,/read-only rules/);
});

test('a wholesale rewrite with thousands of lines still includes the final addition and EOF marker', () => {
  const before = 'a\n'.repeat(2400) + 'old';
  const after = 'b\n'.repeat(2600) + 'new';
  topic('large',before);
  topic('large',after);
  const [item] = rozContext.history(1);
  const {diff} = rozContext.historyDiff(1,item.id);
  assert.equal(applyPatch(before,diff),after);
  assert.match(diff,/\+new\n\\ No newline at end of file\n$/);
});

test('history redacts before generating hunks and never follows unsafe files', () => {
  const root = rozContext.settings(1).workspacePath;
  const file = path.join(root,'profile.md');
  fs.writeFileSync(file,'old?key=private-value');
  rozContext.save(1,{profile:'after'});
  const [item] = rozContext.history(1);
  fs.writeFileSync(file,'new?key=other-value');
  const {diff} = rozContext.historyDiff(1,item.id);
  assert.doesNotMatch(diff,/private-value|other-value/);
  assert.match(diff,/\[REDACTED\]/);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(root,'instructions.md'),file);
  assert.equal(rozContext.historyDiff(1,item.id).target,null);
});

test('rejects entire unsafe proposals, even if only the second file fails; conflicts never clobber a manual edit', async () => {
  for (const extra of [{instructions:'x'}, {readonlyInstructions:'x'}, {memory:''}, {memory:'123456789'}, {memory:'password = abcdefgh'},
    {memory:'sk-123456789'}, {memory:'x'.repeat(16385)}, {memory:'line\n'.repeat(201)}, {noChanges:true}]) {
    await run({...edit,...extra});
    assert.equal(state().lastOutcome,'rejected');
    assert.equal(state().lastDigestUpdatedAt,null);
    assert.equal(rozContext.settings(1).profile,'original profile');
    assert.equal(rozContext.settings(1).memory,'original memory');
    assert.equal(rozContext.settings(1).instructions,'private rule');
  }
  await rozConsolidation.run(1, async () => {
    rozContext.save(1,{memory:'concurrent'});
    return JSON.stringify(edit);
  });
  assert.equal(state().lastOutcome,'conflict');
  assert.equal(rozContext.settings(1).profile,'original profile');
  assert.equal(rozContext.settings(1).memory,'concurrent');
  await rozConsolidation.run(1, async () => { throw Error('secret'); });
  assert.equal(state().lastOutcome,'failed');
  assert.equal(state().lastDigestUpdatedAt,null);
  assert.deepEqual(taskEvents(1,0),[]);
});

function topic(name: string, content: string | null) {
  rozContext.update(1, 'memory', { topic: name, content, mode: content === null ? 'delete' : 'replace', summary: 'manual' });
}

const note = '---\ntitle: Workspace\ndescription: Build conventions\n---\n' + 'Build locally.\n'.repeat(20);

test('consolidation cannot remove, rewrite or invent workspace rules, including explicit defaults', async () => {
  const withRule = (lines: string) => note.replace('title:', lines+'\ntitle:');
  const rules = 'roz_path: "~/work, /other" # keep\nroz_mode: required\nroz_future: original';
  const original = withRule(rules);
  topic('bound',original);
  topic('plain',note + note); // A deletion would still satisfy the unrelated 65% size floor.
  topic('mode',withRule('roz_mode: summary'));
  const history = rozContext.history(1);
  for (const changes of [
    {bound:null}, {bound:note}, {bound:original.replace('roz_mode: required\n','')}, {bound:original.replace('~/work','~/different')},
    {bound:original.replace('required','off')}, {bound:original.replace(' # keep','')},
    {bound:original.replace('roz_future: original\n','')}, {mode:note},
    {plain:withRule('roz_mode: summary')+note}, {plain:withRule('roz_path: /injected')+note},
    {fresh:withRule('roz_path: /injected')}, {fresh:withRule('roz_mode: off')},
  ]) {
    await run({...edit,topics:changes});
    assert.equal(state().lastOutcome,'rejected',JSON.stringify(changes));
    assert.equal(state().lastDigestUpdatedAt,null);
    assert.equal(rozContext.read(1,'bound').content,original);
    assert.equal(rozContext.settings(1).memory,'original memory');
    assert.deepEqual(rozContext.history(1),history);
  }
  const revised = original.replace('title: Workspace','title: Revised') + '\nExample:\nroz_mode: off\n';
  await run({...edit,topics:{bound:revised}});
  assert.equal(state().lastOutcome,'updated');
  assert.equal(rozContext.read(1,'bound').content,revised);
});

test('splits the index, edits and removes topics, then undoes all six files without replay', async () => {
  rozContext.save(1, { memory: 'Build locally.\n'.repeat(20) });
  topic('work', 'existing');
  topic('old', 'obsolete');
  const before = rozContext.settings(1);
  await run({ ...edit, memory: 'See memory/build.md', topics: { build: note, work: 'existing revised', old: null, tools: note } });
  assert.equal(state().lastOutcome, 'updated');
  assert.equal(state().lastSnapshotIds.length, 6);
  assert.equal(state().canUndo, true);
  assert.match(state().lastDiff, /\+\+\+ b\/memory\/build.md\n@@[\s\S]*\+title: Workspace/);
  assert.equal(rozContext.settings(1).memoryTopics[0].summary, 'Workspace · Build conventions');
  assert.equal(rozContext.read(1,'work').content, 'existing revised');
  assert.throws(() => rozContext.read(1,'old'));
  assert.equal(JSON.parse(rozContext.consolidation(1)!).versions['memory/old.md'], null);
  assert.equal(taskEvents(1,0).length, 1);
  assert.match(taskEvents(1,0)[0].body, /memory\/build.md/);
  rozConsolidation.undo(1);
  assert.deepEqual(rozContext.settings(1), before);
  assert.equal(rozContext.read(1,'old').content, 'obsolete');
  assert.equal(rozContext.read(1,'work').content, 'existing');
  await run(edit);
  assert.equal(state().lastOutcome, 'skipped');
});

test('uses local today and a sorted UTF-8 prefix; remaining summaries are read-only even when small', async () => {
  topic('z', 'short');
  topic('e', note);
  for (const name of ['c','b','a','d']) topic(name, '中'.repeat(5461) + '!');
  const dir = rozContext.settings(1).workspacePath;
  fs.unlinkSync(path.join(dir, '.cloudcli-roz/context-v1'));
  fs.unlinkSync(path.join(dir, 'instructions.md'));
  // Consolidation must not create missing instructions or finish first-use migration.
  for (const changes of [{ e: null }, { z: 'rewritten' }]) {
    let payload = '';
    await rozConsolidation.run(1, async (_, prompt) => {
      payload = prompt.split('\n').at(-1)!;
      return JSON.stringify({ ...edit, topics: changes });
    });
    const input = JSON.parse(payload);
    assert.equal(input.readonlyInstructions, '');
    assert.equal(fs.existsSync(path.join(dir, 'instructions.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.cloudcli-roz/context-v1')), false);
    const date = new Date();
    assert.equal(input.today, [date.getFullYear(), date.getMonth()+1, date.getDate()].map(n=>String(n).padStart(2,'0')).join('-'));
    assert.deepEqual(input.topics.slice(0,4), ['a','b','c','d'].map(topic => ({topic, content:'中'.repeat(5461)+'!'})));
    assert.deepEqual(input.topics.slice(4), [
      {topic:'e', summary:'Workspace · Build conventions', readonly:true},
      {topic:'z', summary:'short', readonly:true},
    ]);
    assert.equal(state().lastOutcome, 'rejected');
    assert.equal(state().lastDigestUpdatedAt, null);
  }
  await run({summary:'same',topics:{a: '中'.repeat(5461)+'!'}});
  assert.equal(state().lastOutcome, 'unchanged');
  assert.ok(state().lastDigestUpdatedAt);
  assert.deepEqual(taskEvents(1,0), []);
});

test('rejects invalid topics and over-limit batches before any file, snapshot or cursor changes', async () => {
  for (const name of ['a','b','c','d','e']) topic(name,'before');
  const before = rozContext.history(1);
  for (const topics of [null, [], 'no', {'../x':'x'}, {'X':'x'}, {['a'.repeat(65)]:'x'}, {a:1}, {a:' '},
    {a:'中'.repeat(5462)}, {x:'password: example'}, {x:'sk-abc'}, {missing:null},
    {x:'one',y:'two',z:'three'}, {a:null,b:null}, {a:'changed',b:'changed',c:'changed',d:'changed',e:'changed'}]) {
    await run({...edit, topics});
    assert.equal(state().lastOutcome, 'rejected', JSON.stringify(topics).slice(0,60));
    assert.equal(state().lastDigestUpdatedAt, null);
  }
  assert.deepEqual(rozContext.history(1), before);
  assert.equal(rozContext.settings(1).profile, 'original profile');
  assert.deepEqual(taskEvents(1,0), []);
  await run({summary:'actual changes only',topics:{a:' before ',b:'before',c:'before',d:'before',e:'changed'}});
  assert.equal(state().lastSnapshotIds.length, 1);
});

test('does not create at capacity, but still maintains a workspace above the cap', async () => {
  for (let i=0;i<11;i++) topic('n'+i, 'value');
  await run({...edit,topics:{one:'new',two:'new'}});
  assert.equal(state().lastOutcome, 'rejected');
  topic('n11','value');
  await run({...edit,topics:{n0:null,new:'value'}});
  assert.equal(state().lastOutcome, 'rejected');
  topic('n12','extra');
  await run({summary:'maintenance',topics:{n0:null,n1:'updated'}});
  assert.equal(state().lastOutcome, 'updated');
  assert.equal(rozContext.settings(1).memoryTopics.length, 12);
});

test('protects raw and trimmed pool size and individual files unless a topic absorbs content', async () => {
  topic('a','a'.repeat(100));
  topic('b','b'.repeat(100));
  for (const changes of [
    {memory:'',topics:{new:note}}, {profile:'short',topics:{new:note}}, {memory:'short'},
    {topics:{a:'short'}}, {topics:{a:null,b:'b'.repeat(101)}},
    {topics:{a:' '.repeat(100)+'x',b:'b'.repeat(101)}},
  ]) {
    await run({summary:'unsafe',...changes});
    assert.equal(state().lastOutcome,'rejected');
  }
  await run({summary:'move',memory:'index',topics:{a:'a'.repeat(120)}});
  assert.equal(state().lastOutcome,'updated');
});

test('read-only instructions cannot subsidize even a one-character breach of the 65% floor', async () => {
  rozContext.save(1, {instructions:'rule'.repeat(1000), memory:'a'.repeat(100)});
  await run({summary:'too short', memory:'a'.repeat(64)});
  assert.equal(state().lastOutcome, 'rejected');
  await run({summary:'boundary', memory:'a'.repeat(65)});
  assert.equal(state().lastOutcome, 'updated');
});

test('changes to instructions invalidate edits and noChanges, even when redaction hides the difference', async () => {
  rozContext.save(1, {instructions:'rule sk-abc'});
  for (const [instructions, response] of [['rule sk-def', edit], ['new rule', {noChanges:true}]] as const) {
    await rozConsolidation.run(1, async () => {
      rozContext.save(1, {instructions});
      return JSON.stringify(response);
    });
    assert.equal(state().lastOutcome, 'conflict');
    assert.equal(state().lastDigestUpdatedAt, null);
    assert.equal(rozContext.settings(1).instructions, instructions);
    assert.equal(rozContext.settings(1).memory, 'original memory');
  }
  assert.deepEqual(taskEvents(1,0), []);
});

test('even unrelated topic changes or a schedule toggle invalidate a pending draft', async () => {
  for (const change of [() => topic('a','new'), () => topic('a','manual'), () => topic('a',null),
    () => rozService.saveSettings(1,{consolidation:{enabled:true,hour:3}})]) {
    await rozConsolidation.run(1, async () => { change(); return JSON.stringify(edit); });
    assert.equal(state().lastOutcome,'conflict');
    assert.equal(state().lastDigestUpdatedAt,null);
    assert.equal(rozContext.settings(1).profile,'original profile');
  }
  assert.deepEqual(taskEvents(1,0),[]);
});

test('manual edits, removal or recreation of affected topics block the whole undo', async () => {
  topic('old','obsolete');
  topic('work','original');
  await run({...edit,topics:{old:null,work:'revised work',new:note}});
  assert.equal(state().canUndo,true);
  for (const [name, after, reset] of [['work','manual','revised work'],['new',null,note],['old','manual',null]] as const) {
    topic(name,after);
    assert.equal(state().canUndo,false);
    assert.throws(() => rozConsolidation.undo(1), {statusCode:409});
    assert.equal(rozContext.settings(1).memory,edit.memory);
    topic(name,reset);
    assert.equal(state().canUndo,true);
  }
});

test('undo requires an explicit deleted version and rolls all files back if publication fails', async t => {
  topic('old','obsolete');
  await run({...edit,topics:{old:null,new:note}});
  const raw = rozContext.consolidation(1)!;
  const invalid = JSON.parse(raw);
  delete invalid.versions['memory/old.md'];
  rozContext.consolidation(1, JSON.stringify(invalid), raw);
  assert.equal(state().canUndo,false);
  assert.throws(() => rozConsolidation.undo(1), {statusCode:409});
  rozContext.consolidation(1,raw,JSON.stringify(invalid));
  const current = rozContext.settings(1);
  const original = rozContext.consolidation;
  t.mock.method(rozContext,'consolidation', (owner: number, next?: string) => {
    if (next !== undefined) throw Error('state unavailable');
    return original(owner);
  });
  assert.throws(() => rozConsolidation.undo(1), /state unavailable/);
  assert.deepEqual(rozContext.settings(1),current);
  assert.equal(state().canUndo,true);
});

test('late write failure rolls back replacements, exclusive creation and deletion in reverse', async t => {
  topic('old','obsolete');
  topic('work','original');
  const before = rozContext.settings(1);
  const rename = fs.renameSync;
  let failed = false;
  const mock = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === path.join(before.workspacePath,'memory/work.md')) {
      failed = true;
      throw Error('disk failure');
    }
    rename(from,to);
  });
  syncBuiltinESMExports();
  try {
    await run({...edit,topics:{new:note,old:null,work:'revised work'}});
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(failed);
  assert.equal(state().lastOutcome,'failed');
  assert.equal(state().lastDigestUpdatedAt,null);
  assert.deepEqual(rozContext.settings(1),before);
  assert.equal(rozContext.read(1,'old').content,'obsolete');
  assert.deepEqual(taskEvents(1,0),[]);
});

test('restores and redoes a topic creation, refusing traversal, instructions and linked metadata', () => {
  rozContext.update(1,'memory',{mode:'replace',topic:'work',content:'note',summary:'add'});
  const [entry] = rozContext.history(1);
  assert.equal(entry.file,'memory/work.md');
  assert.ok(!('content' in entry));
  rozContext.restore(1,entry.id);
  assert.throws(() => rozContext.read(1,'work'));
  rozContext.restore(1,rozContext.history(1)[0].id);
  assert.equal(rozContext.read(1,'work').content,'note');
  const root = rozContext.settings(1).workspacePath;
  const dir = path.join(root,'.cloudcli-roz');
  const file = path.join(dir,'history',entry.id);
  for (const target of ['instructions.md','memory/../profile.md','/profile.md']) {
    fs.writeFileSync(file, JSON.stringify({...entry,file:target,content:'bad'}));
    assert.throws(() => rozContext.restore(1,entry.id));
    assert.ok(!rozContext.history(1).some(e => e.id===entry.id));
  }
  assert.throws(() => rozContext.restore(1,'../profile.md'));
  fs.symlinkSync(path.join(root,'profile.md'),path.join(dir,'consolidation.json'));
  assert.throws(state);
});

test('state publication failure rolls back both files and never announces an update', async t => {
  const original = rozContext.consolidation;
  t.mock.method(rozContext,'consolidation', (owner: number, next?: string) => {
    if (next !== undefined) throw new Error('state unavailable');
    return original(owner);
  });
  await assert.rejects(run(edit), /state unavailable/);
  assert.equal(rozContext.settings(1).profile,'original profile');
  assert.equal(rozContext.settings(1).memory,'original memory');
  assert.deepEqual(taskEvents(1,0),[]);
});

test('a later manual change blocks the entire undo, not just the edited file', async () => {
  await run(edit);
  rozContext.save(1,{memory:'manual'});
  assert.equal(state().canUndo,false);
  assert.throws(() => rozConsolidation.undo(1));
  assert.equal(rozContext.settings(1).profile,edit.profile);
  assert.equal(rozContext.settings(1).memory,'manual');
});

test('legacy draft selection survives migration, but an explicit empty auxiliary never falls back', async t => {
  const auxiliary = { provider:'pi', model:'zai-coding-cn/glm-5.3-flash', effort:'medium' };
  const db = getConnection();
  const seed = db.prepare('UPDATE roz_profiles SET settings=?');
  const digest = { ...auxiliary, enabled:false, idleMinutes:45 };
  seed.run(JSON.stringify({ digest }));
  const before = rozService.preferences(1);
  assert.deepEqual(before.auxiliary, auxiliary);
  assert.equal(before.digest?.idleMinutes, 45);
  assert.ok(!Object.hasOwn(before.digest!, 'model'));
  const probe = t.mock.method(sessionControlService, 'validateModel', async (_p: string, _cwd: unknown, model: string) => model);
  const saved = await saveValidatedSettings(1, { requestId:'daily', consolidation:{ enabled:true } });
  assert.equal(saved.digest?.enabled, false);
  assert.deepEqual(probe.mock.calls[0].arguments.slice(2), [auxiliary.model, auxiliary.effort]);
  const row = db.prepare('SELECT settings FROM roz_profiles').get() as { settings:string };
  const stored = JSON.parse(row.settings);
  assert.deepEqual(stored.auxiliary, auxiliary);
  assert.equal(stored.digest.model, undefined);
  assert.equal(stored.digest.idleMinutes, 45);
  await assert.rejects(saveValidatedSettings(1, { requestId:'clear', auxiliary:{ model:'' } }), {statusCode:400});
  await saveValidatedSettings(1, { requestId:'disable', consolidation:{ enabled:false }, auxiliary:{ model:'' } });
  assert.equal(rozService.preferences(1).auxiliary?.model, '');
  seed.run(JSON.stringify({ digest, auxiliary:{ ...auxiliary, model:'' } }));
  for (const patch of [{digest:{enabled:true}}, {consolidation:{enabled:true}}]) {
    await assert.rejects(saveValidatedSettings(1, { requestId:'empty', ...patch }), {statusCode:400});
  }
  assert.equal(probe.mock.callCount(), 1);
});

test('disabling summaries leaves the daily schedule and its in-flight auxiliary draft intact', async t => {
  const auxiliary = { provider:'pi', model:'helper/light', effort:'high' };
  t.mock.method(sessionControlService,'validateModel',async (_p: string, _cwd: unknown, model: string) => model);
  await saveValidatedSettings(1,{ requestId:'both', auxiliary, consolidation:{enabled:true,hour:0} });
  await rozConsolidation.run(1, async config => {
    assert.deepEqual(config, auxiliary);
    await saveValidatedSettings(1, { requestId:'digest-off', digest:{enabled:false} });
    return '{"noChanges":true}';
  }, undefined, true);
  assert.equal(state().lastOutcome, 'unchanged');
  assert.equal(rozService.preferences(1).consolidation?.enabled, true);
  assert.equal(rozService.preferences(1).digest?.enabled, false);
  assert.ok(state().nextRunAt);
});

test('manual runs validate the model, deduplicate and share the periodic worker lane', async t => {
  const now = new Date();
  now.setHours(6,0,0,0);
  t.mock.timers.enable({apis:['Date','setInterval'],now:now.getTime()});
  getConnection().exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.enabled',json('false'))");
  rozService.saveSettings(1,{consolidation:{enabled:true,hour:6}});
  const validate = t.mock.method(sessionControlService,'validateModel',async () => { throw Error('model missing'); });
  const real = rozConsolidation.run;
  const worker = t.mock.method(rozConsolidation,'run', async (owner:number) => real(owner,async () => '{"noChanges":true}'));
  rozDigestWorker.start();
  try {
    await assert.rejects(rozDigestWorker.runNow(1),/model missing/);
    validate.mock.mockImplementation(async () => 'fixture');
    t.mock.timers.tick(900000);
    await rozDigestWorker.drain();
    t.mock.timers.tick(900000);
    await rozDigestWorker.drain();
    assert.equal(worker.mock.callCount(),1);
    const submissions = await Promise.allSettled([rozDigestWorker.runNow(1),rozDigestWorker.runNow(1)]);
    assert.equal(submissions.filter(x=>x.status==='fulfilled').length,1);
    await rozDigestWorker.drain();
    assert.equal(worker.mock.callCount(),2);
  } finally {
    rozDigestWorker.stop();
    await rozDigestWorker.drain();
  }
});

test('switching off needs no working provider and concurrent auxiliary removal cannot be undone by a stale save', async t => {
  rozService.saveSettings(1,{consolidation:{enabled:true,hour:3}});
  const probe = t.mock.method(sessionControlService,'validateModel',async () => { throw Error('offline'); });
  const disabled = await saveValidatedSettings(1,{requestId:'off',consolidation:{enabled:false}});
  assert.equal(disabled.consolidation.enabled,false);
  assert.equal(probe.mock.callCount(),0);
  probe.mock.mockImplementation(async () => {
    getConnection().exec("UPDATE roz_profiles SET settings='{}'");
    return 'fixture';
  });
  await assert.rejects(saveValidatedSettings(1,{requestId:'on',consolidation:{enabled:true}}), { statusCode:409 });
  assert.equal(rozService.preferences(1).digest?.enabled,false);
});

test('an in-flight schedule edit cannot undo a concurrent opt-out with the same auxiliary model', async t => {
  rozService.saveSettings(1,{consolidation:{enabled:true}});
  t.mock.method(sessionControlService,'validateModel',async () => {
    rozService.saveSettings(1,{consolidation:{enabled:false}});
    return 'fixture';
  });
  await assert.rejects(saveValidatedSettings(1,{
    requestId:'edit-hour', consolidation:{enabled:true,hour:6},
  }), {statusCode:409});
  assert.equal(rozService.preferences(1).consolidation?.enabled, false);
});

test('validates opt-in, hour and local daily scheduling', async () => {
  assert.deepEqual(rozService.preferences(1).consolidation,{enabled:false,hour:3});
  for (const hour of [-1,24,1.5,'3']) assert.throws(() => rozService.saveSettings(1,{consolidation:{hour}}));
  rozService.saveSettings(1,{consolidation:{enabled:true,hour:3}});
  const day = new Date();
  day.setHours(2,59);
  assert.equal(rozConsolidation.due(1,day),false);
  day.setHours(3,0);
  assert.equal(rozConsolidation.due(1,day),true);
  await run({noChanges:true});
  assert.equal(rozConsolidation.due(1,day),false);
  getConnection().exec("UPDATE roz_profiles SET settings='{}'");
  assert.throws(() => rozService.saveSettings(1,{consolidation:{enabled:true}}));
});
