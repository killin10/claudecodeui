import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionControlService } from '@/modules/session-control/index.js';
import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { saveValidatedSettings } from '../roz-actions.js';
import { rozConsolidation } from '../roz-consolidation.service.js';
import { rozDigestWorker } from '../roz-digest-worker.js';
import { rozContext } from '../roz-context-store.js';
import { mainPresence, taskContext, taskEvents } from '../roz-events.js';
import { rozService } from '../roz.service.js';

let root: string;
test.beforeEach(async () => {
  closeConnection();
  root = fs.mkdtempSync(path.join(tmpdir(),'roz-consolidation-'));
  process.env.DATABASE_PATH = path.join(root,'auth.db');
  fs.writeFileSync(process.env.DATABASE_PATH,'');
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
  fs.rmSync(root,{recursive:true,force:true});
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

test('updates both files, emits one durable incoming event without a task or turn, and undoes both', async () => {
  let input = '';
  await rozConsolidation.run(1, async (_, prompt) => { input = prompt; return JSON.stringify(edit); });
  assert.match(input,/Stable preference \[REDACTED\]/);
  assert.doesNotMatch(input,/private rule|sk-123456789/);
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

test('rejects entire unsafe proposals, even if only the second file fails; conflicts never clobber a manual edit', async () => {
  for (const extra of [{instructions:'x'}, {memory:''}, {memory:'123456789'}, {memory:'password = abcdefgh'},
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

test('manual runs validate the model, deduplicate and share the periodic worker lane', async t => {
  const now = new Date();
  now.setHours(6,0,0,0);
  t.mock.timers.enable({apis:['Date','setInterval'],now:now.getTime()});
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

test('switching off needs no working provider and concurrent digest disable cannot be undone by a stale save', async t => {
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
