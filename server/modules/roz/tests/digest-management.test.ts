import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, sessionMessagesDb } from '@/modules/database/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';

import { rozDigestWorker } from '../roz-digest-worker.js';
import { resetDigestRuntimeState, rozDigestService } from '../roz-digest.service.js';
import type { RozDigestItem, RozSnapshotDiff } from '../../../../shared/roz.js';

async function setup() {
  resetDigestRuntimeState();
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  getConnection().exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x'),(2,'two','x');
    INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'a','{"digest":{"enabled":true},"auxiliary":{"model":"fixture"}}');
    INSERT INTO sessions(session_id,provider,user_id,custom_name,updated_at) VALUES
      ('chat','antigravity',1,'work sk-secret',datetime('now','-2 hours')),('foreign','pi',2,'private',CURRENT_TIMESTAMP),
      ('managed','pi',1,'Roz',CURRENT_TIMESTAMP),('shell','codex',1,'empty',CURRENT_TIMESTAMP);
    UPDATE sessions SET jsonl_path='/fixture' WHERE session_id IN ('foreign','managed');
    INSERT INTO roz_sessions(id,owner,session_id,directory,model) VALUES('a',1,'managed','/fixture','m');`);
}
function message(i: number) {
  sessionMessagesDb.save({id:String(i),sessionId:'chat',provider:'antigravity',timestamp:new Date().toISOString(),kind:'text',role:'assistant',content:'hello'});
}
async function cleanup() {
  rozDigestWorker.stop(); await rozDigestWorker.drain(); closeConnection(); delete process.env.DATABASE_PATH;
}

test('ordinary digest control routes require owner, hide managed/foreign rows and prioritize accepted reruns', async t => {
  await setup();
  t.after(cleanup);
  message(1);
  t.mock.method(sessionControlService,'show',async () => ({executionState:'idle'}));
  rozDigestWorker.start();
  const {rozRouter} = await import('../roz.routes.js');
  const app = express();
  app.use(express.json(),(req,_res,next) => {if(req.headers.owner) Object.assign(req,{user:{id:Number(req.headers.owner)}}); next();},rozRouter());
  app.use(((err,_req,res,_next) => res.status(err.statusCode ?? 500).json({error:err.message})) as express.ErrorRequestHandler);
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(() => server.close());
  const call = (route:string, method='GET', body?:unknown, owner='1') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/digests/${route}`,{
    method,headers:{owner,'content-type':'application/json'},body:JSON.stringify(body),
  });
  assert.equal((await call('items','GET',undefined,'')).status,401);
  assert.equal((await call('../consolidation/status','GET',undefined,'')).status,401);
  assert.equal((await call('../consolidation/status')).status,200);
  assert.equal((await call('../consolidation/run','POST',{} ,'2')).status,400);
  assert.equal((await call('../context/history')).status,200);
  assert.equal((await call('../context/history/invalid/diff')).status,400);
  const { rozContext } = await import('../roz-context-store.js');
  rozContext.save(1,{profile:'new profile'});
  const [snapshot] = rozContext.history(1);
  const diffUrl = '../context/history/' + snapshot.id + '/diff';
  assert.equal((await call(diffUrl,'GET',undefined,'')).status,401);
  const getDiff = async (owner:string) => (await call(diffUrl,'GET',undefined,owner)).json() as Promise<RozSnapshotDiff>;
  assert.match((await getDiff('1')).diff,/\+new profile/);
  assert.equal((await getDiff('2')).target,null);
  assert.equal((await call('../context/history/invalid/restore','POST',{})).status,400);
  for (const id of ['managed','foreign','shell']) {
    assert.equal((await call(`sessions/${id}`)).status,404);
    assert.equal((await call(`sessions/${id}`,'PATCH',{excluded:true})).status,404);
    assert.equal((await call(`sessions/${id}/rerun`,'POST')).status,404);
  }
  assert.equal((await call('items?status=other')).status,400);
  assert.equal((await call('sessions/chat','PATCH',{excluded:1})).status,400);
  const page = async (filter:string) => ((await (await call('items?status='+filter)).json()) as {items:RozDigestItem[]}).items;
  assert.deepEqual((await page('pending')).map((r:{title:string})=>r.title),['work [REDACTED]']);
  assert.equal((await call('sessions/chat','PATCH',{excluded:true})).status,200);
  assert.equal((await page('excluded'))[0].excluded,true);
  assert.equal((await page('pending')).length,0);
  assert.equal((await call('sessions/chat/rerun','POST')).status,400);
  assert.equal((await call('sessions/chat','PATCH',{excluded:false})).status,200);
  assert.equal((await page('pending'))[0].sourceMsgCount,0);
  const get = async () => (await call('sessions/chat')).json();
  const patch = async (excluded: boolean | null) => (await call('sessions/chat','PATCH',{excluded})).json();
  assert.deepEqual(await get(),{excluded:false,override:false,reason:null});
  const db = getConnection();
  db.exec("UPDATE roz_profiles SET settings=json_remove(settings,'$.auxiliary')");
  assert.equal((await call('sessions/chat/rerun','POST')).status,400);
  assert.equal((await call('backfill','POST',{})).status,400);
  db.exec(`UPDATE roz_profiles SET settings='{"auxiliary":{"model":"fixture"},"digest":{"enabled":true,"excludedProjects":["/a/b"]}}';
    INSERT INTO projects(project_id,project_path) VALUES('child','/a/foo/../b/child'),('boundary','/a/bc');
    UPDATE sessions SET project_path='/a/foo/../b/child' WHERE session_id='chat'`);
  assert.deepEqual(await patch(null),{excluded:true,override:null,reason:'project'});
  assert.equal((await page('excluded'))[0].excludeReason,'project');
  assert.deepEqual(await patch(true),{excluded:true,override:true,reason:'manual'});
  assert.equal((await call('sessions/chat/rerun','POST')).status,400);
  assert.deepEqual(await patch(false),{excluded:false,override:false,reason:null});
  db.exec("UPDATE sessions SET project_path='/a/bc' WHERE session_id='chat'");
  assert.deepEqual(await patch(null),{excluded:false,override:null,reason:null});
  getConnection().exec("UPDATE sessions SET updated_at=CURRENT_TIMESTAMP WHERE session_id='chat'");
  assert.equal((await call('sessions/chat/rerun','POST')).status,202);
  await rozDigestWorker.drain();
  assert.equal((await page('ready'))[0].summary,'hello');
  const event = rozDigestService.status(1).recentEvents[0];
  assert.deepEqual(await patch(true),{excluded:true,override:true,reason:'manual'});
  assert.deepEqual(rozDigestService.list(1,{}).items,[]);
  await patch(false);
  assert.equal((await page('ready'))[0].summary,'hello');
  assert.equal(event.mode,'rule'); assert.equal(event.title,'work [REDACTED]');
  assert.deepEqual(rozDigestService.status(2).recentEvents,[]);
});

test('an exclusion during the count probe blocks automatic transcript collection, not explicit reading', async t => {
  await setup();
  t.after(cleanup);
  message(1);
  getConnection().exec("UPDATE sessions SET updated_at=datetime('now','-2 hours') WHERE session_id='chat'");
  const { sessionsService } = await import('@/modules/providers/index.js');
  const { rozSessionReader } = await import('../roz-session-reader.service.js');
  const { sweepDigests } = await import('../roz-digest.service.js');
  t.mock.method(sessionControlService,'show',async () => ({executionState:'idle'}));
  const fetch = sessionsService.fetchHistory.bind(sessionsService);
  const probe = t.mock.method(sessionsService, 'fetchHistory', async (...args: Parameters<typeof fetch>) => {
    const result = await fetch(...args);
    getConnection().exec("INSERT OR REPLACE INTO session_extensions(session_id,digest_excluded) VALUES('chat',1)");
    return result;
  });
  await sweepDigests(1);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(getConnection().prepare('SELECT 1 FROM session_digests').get(), undefined);
  await sweepDigests(1);
  assert.equal(probe.mock.callCount(), 1);
  const page = await rozSessionReader.read(1, { sessionId:'chat', direction:'forward' });
  assert.equal(page.digestExcluded, true);
  assert.equal(page.messages[0].content, 'hello');
  probe.mock.restore();
  getConnection().exec('DELETE FROM session_extensions');
  let calls = 0;
  await sweepDigests(1, 7, {
    running: async () => false,
    read: async () => ({ total:1, messages:[{ role:'user', kind:'text', content:'Keep this decision private even during generation.' }] }),
    draft: async () => {
      calls++;
      getConnection().exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES('chat',1)");
      return '{"summary":"private","topics":[],"decisions":[],"artifacts":[],"openItems":[]}';
    },
  });
  assert.equal(calls, 1);
  assert.equal(getConnection().prepare('SELECT 1 FROM session_digests').get(), undefined);
});

test('five-slice checkpoints resume after 30 seconds, then return to periodic cadence; stop cancels the continuation', async t => {
  await setup();
  t.after(cleanup);
  for(let i=0;i<501;i++) message(i);
  getConnection().exec("UPDATE sessions SET updated_at=datetime('now','-2 hours') WHERE session_id='chat'");
  t.mock.method(sessionControlService,'show',async () => ({executionState:'idle'}));
  const now=Date.now();
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now});
  rozDigestWorker.start(); rozDigestWorker.backfill(1); await rozDigestWorker.drain();
  const status=()=>rozDigestService.status(1);
  assert.equal(status().recentEvents[0].outcome,'partial');
  assert.equal(Date.parse(status().nextRunAt!),now+30000);
  t.mock.timers.tick(30000); await rozDigestWorker.drain();
  assert.equal(status().readyCount,1);
  assert.equal(Date.parse(status().nextRunAt!),now+900000);
  rozDigestWorker.rerun(1,'chat'); await rozDigestWorker.drain();
  assert.equal(Date.parse(status().nextRunAt!),now+60000);
  rozDigestWorker.stop(); t.mock.timers.tick(900000); await rozDigestWorker.drain();
  assert.equal(status().nextRunAt,null);
  assert.equal(status().recentEvents[0].outcome,'partial');
});
