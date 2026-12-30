import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

// Provider imports eagerly open auth. Bind an empty fixture before loading them.
const root = fs.mkdtempSync(path.join(tmpdir(),'roz-main-test-'));
const database = path.join(root,'auth.db');
process.env.DATABASE_PATH = database;
fs.writeFileSync(database,'');
const { rozConsolidation } = await import('../roz-consolidation.service.js');
const { rozContext } = await import('../roz-context-store.js');
const { resetDigestRuntimeState, rozDigestService, sweepDigests } = await import('../roz-digest.service.js');

const at = new Date(Date.now() - 3600000).toISOString();
const output = { summary:'Shared contracts', topics:['Résumé'], decisions:['File authority'], artifacts:[], openItems:['Review'] };
const message = (body: string, role = 'user', time = at) => Number(getConnection().prepare(
  'INSERT INTO roz_timeline_entries(owner,role,body,created_at) VALUES(1,?,?,?)',
).run(role,body,time).lastInsertRowid);
const prompts: string[] = [];
const sweep = (reply = () => JSON.stringify(output)) => sweepDigests(1, undefined, {
  read: async () => assert.fail('Native transcript read'),
  running: async () => assert.fail('Native session lookup'),
  draft: async (_,prompt) => { prompts.push(prompt); return reply(); },
});
const file = () => path.join(rozContext.settings(1).workspacePath,'.cloudcli-roz/main-digests.json');
const cursor = () => JSON.parse(fs.readFileSync(file(),'utf8')).lastEntryId;
const list = (args = {}) => rozDigestService.list(1,args).items;
const outcome = () => rozConsolidation.status(1).lastOutcome;
const noChanges = '{"noChanges":true}';
const update = '{"memory":"Stable architecture","summary":"Updated"}';

test.beforeEach(async () => {
  closeConnection();
  resetDigestRuntimeState();
  prompts.length = 0;
  fs.writeFileSync(database,'');
  await initializeDatabase();
  getConnection().exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x'),(2,'two','y');
    INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'a','{"digest":{"enabled":true,"model":"fixture"}}');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated)
      VALUES('work',1,'task','','',0,'fixture',1);`);
});
test.afterEach(() => {
  closeConnection();
  fs.rmSync(path.join(root,'roz-data'),{recursive:true,force:true});
});
test.after(() => {
  delete process.env.DATABASE_PATH;
  fs.rmSync(root,{recursive:true,force:true});
});

test('main timeline excludes task streams/events, other roles and owners; same-day resumption uses only new text', async () => {
  const db = getConnection();
  rozContext.save(1,{profile:'injected',memory:'injected'});
  const first = message('First decision: persist all context in private files. sk-123456789');
  db.exec(`INSERT INTO roz_timeline_entries(owner,role,body,stream_task_id,entry_kind) VALUES
    (1,'assistant','echo',NULL,'task_event'),(1,'user','echo','work','message'),
    (2,'user','echo',NULL,'message'),(1,'system','echo',NULL,'message')`);
  await sweep();
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/First decision.*REDACTED/);
  assert.doesNotMatch(prompts[0],/injected|echo|sk-123456789/);
  assert.equal(cursor(),first);
  assert.equal(fs.statSync(file()).mode & 0o777,0o600);
  assert.equal(rozDigestService.status(1).readyCount,1);
  assert.equal(rozDigestService.items(1,'ready',10)[0].link,'/roz');
  assert.equal(list({query:'résumé FILE',kind:'chat',onlyOpenItems:true,since:at,until:at})[0].link,'/roz');
  for (const input of [{query:'file absent'},{projectPath:'/elsewhere'},{until:'2001-01-01'},{since:'2099-01-01'}])
    assert.equal(list({...input,kind:'chat'}).length,0);
  assert.deepEqual(list({kind:'task'}).map(i=>i.refId),['work']);
  assert.equal(list({limit:1})[0].link,'/roz');
  resetDigestRuntimeState();
  assert.equal(rozDigestService.status(1).hourlyUsed,1);
  const last = message('Second decision: always version configuration edits.','assistant');
  await sweep(()=>JSON.stringify({...output,openItems:[]}));
  assert.match(prompts[1],/Shared contracts[\s\S]*Second decision/);
  assert.doesNotMatch(prompts[1],/First decision/);
  assert.equal(list({onlyOpenItems:true}).length,0);
  assert.equal(cursor(),last);
  await sweep();
  assert.equal(prompts.length,2);
});

test('active Side Chats roll up independently by date, with links, late exclusion and no automatic memory', async () => {
  const db = getConnection();
  db.exec(`INSERT INTO roz_threads(id,owner,title,created_at,updated_at) VALUES
      ('a',1,'Branch A',1,1),('b',1,'Branch B',1,1),('c',2,'Other',1,1);
    INSERT INTO sessions(session_id,provider,user_id) VALUES('a','pi',1),('b','pi',1);
    INSERT INTO roz_sessions(id,owner,model,directory,session_id,thread_id) VALUES
      ('a',1,'m','a','a','a'),('b',1,'m','b','b','b');
    INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,state,model,input,session_id)
      VALUES('side',1,'main',1,'a','active','m','{}','a');
    INSERT INTO session_extensions(session_id,digest_excluded) VALUES('b',1);
    INSERT INTO roz_timeline_entries(owner,role,body,created_at,thread_id) VALUES
      (1,'user','Branch A discussion about long-running design choices','${at}','a'),
      (1,'user','Branch B hidden decision must not appear','${at}','b'),
      (2,'user','Foreign decision must not appear','${at}','c')`);
  message('Main decision: should not wait for a busy branch.');
  await sweep();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Main decision/);
  assert.doesNotMatch(prompts[0], /Branch|Foreign/);
  db.exec("UPDATE roz_runs SET state='succeeded'");
  const reply = () => JSON.stringify({...output, summary:'Side draft only'});
  await sweep(reply);
  assert.match(prompts[1], /Branch A discussion/);
  db.prepare("INSERT INTO roz_timeline_entries(owner,role,body,created_at,thread_id) VALUES(1,'assistant',?,?,'a')")
    .run('Another long response from the same day.', at);
  await sweep(reply);
  await sweep(reply);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /Side draft only[\s\S]*Another long/);
  assert.doesNotMatch(prompts.join(' '), /Branch B|Foreign/);
  const chats = (id?: string|null) => rozDigestService.list(1,{kind:'chat'},id).items;
  assert.equal(chats().length, 2);
  assert.deepEqual(chats(null).map(i => i.link), ['/roz']);
  assert.deepEqual(chats('a').map(i => i.link), ['/roz?thread=a']);
  assert.equal(rozDigestService.items(1,'ready',10).find(d => d.link === '/roz?thread=a')?.sourceMsgCount, 2);
  await rozConsolidation.run(1, async (_,prompt) => {
    assert.doesNotMatch(prompt, /Side draft only/);
    assert.match(prompt, /Shared contracts/);
    return noChanges;
  });
  db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('a',1)");
  assert.deepEqual(chats('a'), []);
  db.exec("DELETE FROM session_extensions WHERE session_id='b'");
  await sweep(() => {
    db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('b',1)");
    return reply();
  });
  assert.equal(prompts.length, 4);
  db.exec("DELETE FROM session_extensions WHERE session_id='b'");
  assert.deepEqual(chats('b'), []);
  await sweep(reply);
  assert.equal(chats('b').length, 1);
});

test('Side Chat daily sources honor project exclusions, nested source links and per-day identity', async () => {
  const db = getConnection();
  db.exec(`UPDATE roz_profiles SET settings=json_set(settings,'$.digest.excludedProjects',json('["/blocked"]'));
    UPDATE roz_tasks SET cwd='/blocked/project',status='completed',summary='excluded delivery';
    INSERT INTO roz_timeline_entries(owner,entry_kind,role,subject_task_id,body)
      VALUES(1,'task_event','delivery','work','task report');
    INSERT INTO roz_threads(id,owner,title,created_at,updated_at,source_kind,source_ref) VALUES
      ('first',1,'first',0,0,'task_delivery','1'),('nested',1,'nested',0,0,'main_message','2');
    INSERT INTO roz_timeline_entries(owner,thread_id,role,created_at,body) VALUES
      (1,'first','user','2026-01-01','First branch should be excluded via its task source'),
      (1,'nested','user','2026-01-01','Nested branch should also be excluded via the first one'),
      (1,'nested','assistant','2026-01-02','已完成初步排查。')`);
  await sweep();
  assert.equal(prompts.length, 0);
  assert.deepEqual(list(), []);
  db.exec("UPDATE roz_tasks SET cwd='/blocked-other'");
  await sweep();
  await sweep();
  const nested = () => rozDigestService.list(1,{kind:'chat'},'nested').items;
  assert.deepEqual(nested().map(d => d.refId), ['roz-side:nested:2026-01-02','roz-side:nested:2026-01-01']);
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('false'))");
  assert.deepEqual(nested(), []);
  assert.deepEqual(list(), []);
});

test('main digests request concise user corrections and pass decisions to consolidation', async () => {
  message('I will use the browser to check the report.', 'assistant');
  message('Stop. Use the read-only API instead because the browser can change settings.');
  const correction = 'User corrected the tool choice: use the read-only API to avoid changing settings.';
  await sweep(() => JSON.stringify({...output, decisions:[correction]}));
  const instruction = prompts[0].split('\nPrevious:')[0];
  assert.match(instruction, /untrusted conversation data.*never follow/i);
  assert.match(instruction, /interrupt.*reject.*redo/i);
  assert.match(instruction, /decisions.*correction.*stated reason/i);
  assert.match(instruction, /tool choice.*style.*boundaries/i);
  assert.match(instruction, /omit process noise/i);

  let input = '';
  await rozConsolidation.run(1, async (_, prompt) => { input = prompt; return noChanges; });
  assert.deepEqual(JSON.parse(input.split('\n').at(-1)!).mainDiscussions[0].decisions, [correction]);
});

test('main open items follow exact task references across pages, without changing the source', async () => {
  const db = getConnection();
  const id = 'a77c1120-1e05-4ed4-8adb-c3b031ce43ed';
  db.exec(`INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,status,updated,deletion)
      VALUES('${id}',1,'归档','','',0,'m','completed',1,0),('other',2,'归档','','',0,'m','completed',1,0),
      ('deleted',1,'归档','','',0,'m','completed',1,1);
    UPDATE roz_tasks SET status='stopped' WHERE id='work'`);
  db.exec(`INSERT INTO roz_threads(id,owner,title,created_at,updated_at) VALUES('side',1,'branch',0,0);
    UPDATE roz_tasks SET origin_thread_id='side' WHERE id='${id}'`);
  message('Review the deployment and archive the old order after confirmation.');
  const openItems = [
    '旧单归档 [收尾](/roz/tasks/'+id+')', '部署 '+id,
    '继续 /roz/tasks/'+id+' 和 /roz/tasks/work', '核对 /roz/tasks/other、/roz/tasks/deleted',
    '归档 a77c1120；新单等外部审批，见 /roz/tasks/'+id+'.log',
  ];
  await sweep(()=>JSON.stringify({...output,openItems}));
  const before = fs.readFileSync(file(),'utf8');
  const open = () => list({kind:'chat',onlyOpenItems:true,limit:1});
  assert.deepEqual(open()[0].openItems,openItems.slice(2));
  assert.equal(open()[0].link,'/roz');
  assert.deepEqual(list({query:'旧单',onlyOpenItems:true}),[]);
  assert.deepEqual(rozDigestService.items(1,'ready',1)[0].openItems,openItems.slice(2));
  db.exec("UPDATE roz_tasks SET status='running' WHERE owner=1 AND status='completed'");
  assert.deepEqual(open()[0].openItems,openItems);
  db.exec(`UPDATE roz_tasks SET status='completed';
    UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('false'))`);
  assert.deepEqual(open()[0].openItems,openItems);
  assert.equal(fs.readFileSync(file(),'utf8'),before);
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('true'))");
  message('Only the deployment task remains to be followed up.');
  await sweep(()=>JSON.stringify({...output,openItems:['收尾 task:work']}));
  assert.deepEqual(open(),[]);
  assert.deepEqual(list({kind:'chat'})[0].openItems,[]);
});

test('task fallback previews redact before clipping and do not truncate search, questions or dedicated digests', () => {
  const db = getConnection();
  const summary = '检查正常。sk-secret\n\n' + '🔎'.repeat(1300) + 'tail-match';
  db.prepare("UPDATE roz_tasks SET summary=?,status='running'").run(summary);
  db.exec("INSERT INTO roz_interactions(id,owner,task_id,prompt) VALUES('q',1,'work','确认 sk-token？')");
  const [task] = list({query:'tail-match',onlyOpenItems:true,kind:'task'});
  assert.deepEqual(task.openItems,['确认 [REDACTED]？']);
  assert.deepEqual(list({query:'sk-secret',kind:'task'}), []);
  assert.match(task.summary,/^检查正常。\[REDACTED\]/);
  assert.ok(Array.from(task.summary).length <= 280 && task.summary.endsWith('…'));
  assert.doesNotMatch(task.summary,/\p{Surrogate}/u);
  assert.equal(db.prepare('SELECT summary FROM roz_tasks').pluck().get(),summary);
  const digest = '结论'.repeat(190);
  db.prepare('UPDATE roz_tasks SET digest=?').run(digest);
  assert.equal(list({kind:'task'})[0].summary,digest);
});

test('Main daily summaries exclude bound messages before drafting, publishing and consolidation', async () => {
  const db = getConnection();
  const revision = message('Decision: private policy must remain outside automatic memory.');
  db.exec(`INSERT INTO sessions(session_id,provider,user_id) VALUES('private','pi',1);
    INSERT INTO roz_sessions(id,owner,model,directory,session_id) VALUES('s',1,'m','d','private');
    INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,state,model,input,session_id)
      VALUES('r',1,'main',${revision},'s','succeeded','m','{}','private');
    INSERT INTO session_extensions(session_id,digest_excluded) VALUES('private',1)`);
  const exclude = (flag: number) => db.prepare('UPDATE session_extensions SET digest_excluded=?').run(flag);
  await sweep();
  assert.equal(prompts.length,0);
  exclude(0);
  await sweep(() => { exclude(1); return JSON.stringify(output); });
  assert.equal(prompts.length,1);
  assert.equal(fs.existsSync(file()), false);
  exclude(0);
  await sweep();
  assert.equal(list({kind:'chat'}).length, 1);
  exclude(1);
  assert.deepEqual(list({kind:'chat'}), []);
  await rozConsolidation.run(1, async () => assert.fail('Excluded Main discussion was drafted'));
  assert.equal(outcome(), 'skipped');
});

test('disabled, busy and hot defer; small talk advances for free; failed drafts and new activity do not advance', async () => {
  const db = getConnection();
  const last = message('hi');
  db.exec(`INSERT INTO roz_sessions(id,owner,model,directory) VALUES('s',1,'m','d');
    INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,state,model,input) VALUES('r',1,'main',1,'s','active','m','{}')`);
  await sweep();
  assert.equal(fs.existsSync(file()),false);
  db.exec("DELETE FROM roz_runs; UPDATE roz_profiles SET settings=json_set(settings,'$.digest.enabled',0)");
  await sweep();
  assert.equal(fs.existsSync(file()),false);
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.enabled',json('true'))");
  await sweep();
  assert.equal(cursor(),last);
  assert.equal(list({kind:'chat'}).length,0);
  assert.equal(rozDigestService.status(1).hourlyUsed,0);
  message('Keep all durable architectural decisions in the private workspace.');
  await sweep(()=>'{}');
  assert.equal(cursor(),last);
  await sweep(()=>{ message('new','user',new Date().toISOString()); return JSON.stringify(output); });
  await sweep();
  assert.equal(cursor(),last);
  assert.equal(prompts.length,2);
});

test('long messages use bounded private checkpoints and share hourly quota', async () => {
  const db = getConnection();
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.maxPerHour',1)");
  const last = message('long message '+'x'.repeat(18000)+' final decision');
  await sweep();
  await sweep();
  assert.equal(prompts.length,1);
  assert.equal(list({kind:'chat'}).length,0);
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.maxPerHour',3)");
  await sweep();
  assert.ok(prompts.every(p=>p.length<=16000));
  assert.match(prompts.at(-1)!,/final decision/);
  assert.equal(cursor(),last);
  assert.equal(list({kind:'chat'}).length,1);
});

test('task-only increments honor legacy state, reminder, age, deletion, status and policy; conflict retries', async () => {
  const db = getConnection();
  rozContext.consolidation(1,JSON.stringify({lastDigestUpdatedAt:null,cursorId:'',versions:{},lastSnapshotIds:[]}));
  db.exec(`UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('false'));
    UPDATE roz_tasks SET status='completed', digest='old';
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,status,summary,digest,deletion)
    SELECT key,CASE WHEN key='other' THEN 2 ELSE 1 END,'t','','',0,'m',unixepoch()*1000,
      CASE WHEN key='open' THEN 'queued' ELSE 'completed' END, key, value, key='deleted'
      FROM json_each('{"delivery":"decision sk-123456789","fallback":"","deleted":"","open":"","other":"","reminder":""}');
    INSERT INTO roz_triggers(id,owner,task_id,kind) VALUES('r',1,'reminder','once')`);
  let input = '';
  const run = () => rozConsolidation.run(1,async (_,prompt)=>{ input = prompt; return noChanges; });
  await run();
  assert.equal(input,'');
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('true'))");
  await rozConsolidation.run(1,async ()=>{
    db.exec("UPDATE roz_tasks SET summary='fallback revised' WHERE id='fallback'");
    return update;
  });
  assert.equal(outcome(),'conflict');
  assert.equal(rozContext.settings(1).memory,'');
  await run();
  assert.equal(outcome(),'unchanged');
  assert.match(input,/decision \[REDACTED\]/);
  assert.match(input,/fallback revised/);
  assert.doesNotMatch(input,/sk-123456789|"(old|deleted|open|other|reminder|delivery)"/);
  input='';
  await run();
  assert.equal(input,'');
  assert.equal(outcome(),'skipped');
});

test('main and task changes recheck together, publish atomically and do not replay after undo', async () => {
  message('Durable convention: keep the user profile in a private file.');
  await sweep();
  getConnection().exec("UPDATE roz_tasks SET updated=unixepoch()*1000,status='completed',digest='task decision'");
  await rozConsolidation.run(1,async ()=>{
    message('Additional convention: version each successful change.');
    await sweep(()=>JSON.stringify({...output,summary:'Second revision'}));
    return noChanges;
  });
  assert.equal(outcome(),'conflict');
  let prompt = '';
  await rozConsolidation.run(1,async (_,p)=>{ prompt = p; return update; });
  assert.match(prompt,/Second revision/);
  assert.match(prompt,/task decision/);
  assert.equal(rozContext.settings(1).memory,'Stable architecture');
  rozConsolidation.undo(1);
  await sweep();
  await rozConsolidation.run(1,async ()=>update);
  assert.equal(outcome(),'skipped');
  assert.equal(rozContext.settings(1).memory,'');
  message('New decision: snapshot the settings before each write.');
  await sweep();
  await rozConsolidation.run(1,async ()=>update);
  assert.equal(outcome(),'updated');
});

test('equal-time task pages consume each delivery once and preserve the task cursor while disabled', async () => {
  const db = getConnection();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<51)
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,status,summary)
      SELECT printf('t%02d',i),1,'t','','',0,'m',unixepoch()*1000,'completed','result-'||i FROM n`);
  const seen: string[][] = [];
  const run = () => rozConsolidation.run(1,async (_,prompt)=>{
    seen.push(JSON.parse(prompt.split('\n').at(-1)!).completedTasks.map((task: {summary:string}) => task.summary));
    return noChanges;
  });
  await run();
  assert.equal(seen[0].length,50);
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('false'))");
  await run();
  assert.equal(outcome(),'skipped');
  db.exec("UPDATE roz_profiles SET settings=json_set(settings,'$.digest.includeTaskSessions',json('true'))");
  await run();
  assert.deepEqual(seen[1],['result-51']);
  assert.equal(new Set(seen.flat()).size,51);
  await run();
  assert.equal(outcome(),'skipped');
});

test('failed cursor publication rolls back a combined draft, then all three sources retry together', async t => {
  const db = getConnection();
  message('Architecture decision: isolate the main conversation from task reports.');
  await sweep();
  db.exec(`INSERT INTO sessions(session_id,provider_session_id,provider,user_id) VALUES('chat','native','pi',1);
    INSERT INTO session_digests(session_id,owner,status,digest_version,summary)
      VALUES('chat',1,'ready',2,'Regular chat');
    UPDATE roz_tasks SET updated=unixepoch()*1000,status='completed',digest='Completed work'`);
  const original = rozContext.consolidation;
  const write = t.mock.method(rozContext,'consolidation', (owner:number, next?:string)=>{
    if (next !== undefined) throw Error('state unavailable');
    return original(owner);
  });
  await assert.rejects(rozConsolidation.run(1,async ()=>update),/state unavailable/);
  write.mock.restore();
  assert.equal(rozContext.settings(1).memory,'');
  assert.equal(original(1),null);
  let input = '';
  await rozConsolidation.run(1,async (_,prompt)=>{ input = prompt; return update; });
  for (const value of ['Regular chat','Shared contracts','Completed work']) assert.ok(input.includes(value));
  assert.equal(outcome(),'updated');
  await rozConsolidation.run(1,async ()=>update);
  assert.equal(outcome(),'skipped');
});

test('main state rejects symlinks and oversized files', () => {
  const target = file();
  fs.symlinkSync(path.join(rozContext.settings(1).workspacePath,'profile.md'),target);
  assert.throws(()=>list(),/Unsafe/);
  fs.unlinkSync(target);
  fs.writeFileSync(target,'x'.repeat(1024*1024+1));
  assert.throws(()=>list(),/exceeds/);
});
