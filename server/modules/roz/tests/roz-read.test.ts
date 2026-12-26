import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { apiKeysDb, closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

test('Roz API keys can only read scoped task metadata', async t => {
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  t.after(closeConnection);
  const db = getConnection();
  assert.equal(db.name, ':memory:');
  db.exec(`
    INSERT INTO users(username,password_hash) VALUES ('one','x'), ('two','x');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,summary,cwd,status) VALUES
      ('mine',1,'Release','private requirement','criteria',0,'m',200,'private question','/Users/private','waiting'),
      ('old',1,'Earlier release','private','',0,'m',100,'','','completed'),
      ('foreign',2,'Other','private','',0,'m',300,'','','completed'),
      ('gone',1,'Deleted','private','',0,'m',400,'','','completed');
    UPDATE roz_tasks SET deletion=2 WHERE id='gone';
    INSERT INTO roz_interactions(id, owner, task_id, prompt) VALUES ('q',1,'mine','private question');
    INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES
      ('a','mine',1,'Index','private artifact'),('b','foreign',1,'Other index','other body'),
      ('c','mine',2,'/Users/private/report','body');
    INSERT INTO roz_sessions(id,owner,task_id,model,directory,report_token) VALUES ('s',1,'mine','m','/private','secret');
    INSERT INTO roz_runs(id,seq,owner,task_id,revision,roz_session_id,model,input,error,capability,state,created_at) VALUES
      ('a',1,1,'mine',1,'s','m','private input','private error','secret','failed','2026-01-01'),
      ('b',1,1,'mine',1,'s','m','private input','','secret','succeeded','2026-01-01');
    INSERT INTO roz_timeline_entries(owner,subject_task_id,run_id,entry_kind,role,body) VALUES
      (1,'mine','b','task_event','question','private question'),
      (2,'foreign','b','task_event','delivery','private other');
  `);
  const key = apiKeysDb.createApiKey(1, 'reader');
  const other = apiKeysDb.createApiKey(2, 'reader');
  const ordinary = apiKeysDb.createApiKey(1, 'ordinary');
  process.env.CLOUDCLI_ROZ_READ_KEY_IDS = `, ${key.id}, ,${other.id},`;
  // Exercise the real mount points: a user key alone cannot enter the Web router.
  // eslint-disable-next-line boundaries/no-unknown
  const { mountForkAuthenticatedRoutes, mountForkPublicRoutes } = await import('../../../fork-bootstrap.js');
  const app = express();
  mountForkPublicRoutes(app, []);
  const { rozReadRouter } = await import('../roz-read.routes.js');
  delete process.env.CLOUDCLI_ROZ_READ_KEY_IDS;
  app.use('/default', rozReadRouter());
  const warn = t.mock.method(console, 'warn', () => {});
  for (const value of ['"1,2"', '0', '-1', '1.5', '9007199254740992', key.apiKey]) {
    process.env.CLOUDCLI_ROZ_READ_KEY_IDS = key.id + ',' + value;
    app.use('/invalid-' + warn.mock.callCount(), rozReadRouter());
  }
  delete process.env.CLOUDCLI_ROZ_READ_KEY_IDS;
  const warnings = warn.mock.calls.map(call => call.arguments.join(' '));
  warn.mock.restore();
  mountForkAuthenticatedRoutes(app, (_req, res) => { res.sendStatus(401); }, []);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string, apiKey = key.apiKey, method = 'GET') =>
    fetch(url + '/api/roz-read/v1' + path, { method, headers: { 'x-api-key': apiKey } });
  const changes = () => db.prepare('SELECT total_changes()').pluck().get();
  const initial = changes();
  await t.test('default and malformed grants deny valid keys without logging configured secrets', async () => {
    assert.equal(warnings.length, 6);
    assert.ok(warnings.every(message => message.includes('CLOUDCLI_ROZ_READ_KEY_IDS') && !message.includes(key.apiKey)));
    for (const prefix of ['default', ...warnings.map((_, i) => 'invalid-' + i)]) {
      const response = await fetch(url + '/' + prefix + '/tasks', { headers: { 'x-api-key': key.apiKey } });
      assert.equal(response.status, 403, prefix);
    }
  });
  for (const path of ['/api/roz/tasks/mine', '/api/roz/tasks/mine/commands']) {
    const result = await fetch(url + path, {
      method: path.endsWith('commands') ? 'POST' : 'GET', headers: { 'x-api-key': key.apiKey },
    });
    assert.equal(result.status, 401);
  }
  assert.equal((await get('/tasks', 'secret')).status, 401);
  assert.equal((await get('/tasks', ordinary.apiKey)).status, 403);
  for (const path of ['/tasks/foreign', '/tasks/gone', '/tasks/foreign/runs', '/tasks/gone/runs',
    '/tasks/mine/artifacts/a', '/memory/test', '/settings']) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await get('/tasks/mine', other.apiKey)).status, 404);
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    for (const path of ['/tasks', '/tasks/mine', '/tasks/mine/commands', '/memory']) {
      assert.ok((await get(path, key.apiKey, method)).status >= 400);
    }
  }
  for (const path of ['/tasks?owner=2', '/tasks?query=foo', '/tasks?since=bad', '/tasks?search=a&search=b',
    '/tasks?maxItems=0', '/tasks/mine?body=true', '/tasks/mine/runs?beforeRun=']) {
    assert.equal((await get(path)).status, 400, path);
  }
  const list = async (path: string) => await (await get(path)).json() as {
    items: Array<{ id: string; title: string }>; nextToken: string | null;
  };
  const page = await list('/tasks?search=release&maxItems=1');
  assert.deepEqual(page.items, [{ id: 'mine', title: 'Release', status: 'waiting', updated: 200 }]);
  assert.ok(page.nextToken);
  const next = '&startingToken=' + page.nextToken;
  assert.deepEqual(await (await get('/tasks?search=release' + next)).json(), {
    items: [{ id: 'old', title: 'Earlier release', status: 'completed', updated: 100 }], nextToken: null,
  });
  assert.equal((await get('/tasks?search=other' + next)).status, 400);
  assert.equal((await get('/tasks?search=release' + next, other.apiKey)).status, 400);
  const filter = '/tasks?status=waiting&since=1970-01-01T00:00:00.150Z&until=1970-01-01T00:00:00.250Z';
  assert.deepEqual((await list(filter)).items, page.items);
  assert.deepEqual(await (await get('/tasks/mine')).json(), {
    id: 'mine', revision: 1, status: 'waiting', pendingInput: true, progress: { runCount: 2, openRuns: 0 },
    artifacts: [{ id: 'c', version: 2, title: '[REDACTED]' }, { id: 'a', version: 1, title: 'Index' }],
    link: '/roz/tasks/mine',
  });
  const runs = '/tasks/mine/runs?maxItems=1';
  const first = await (await get(runs)).json();
  assert.deepEqual(first, { items: [{ id: 'b', state: 'succeeded', createdAt: '2026-01-01',
    startedAt: null, finishedAt: null, summary: 'Input requested' }], beforeRun: 'b' });
  const last = await (await get(runs + '&beforeRun=b')).json() as { items: Array<{ id: string }>; beforeRun: string | null };
  assert.equal(last.beforeRun, null);
  assert.equal(last.items[0].id, 'a');
  assert.doesNotMatch(JSON.stringify(last), /secret|private|input|error|capability/i);
  assert.deepEqual(await (await get(runs + '&beforeRun=unknown')).json(), { items: [], beforeRun: null });
  assert.equal(changes(), initial);
  const taskTitle = db.prepare("UPDATE roz_tasks SET title=? WHERE id='mine'");
  const artifactTitle = db.prepare("UPDATE roz_artifacts SET title=? WHERE id='c'");
  const artifact = async () => {
    const detail = await (await get('/tasks/mine')).json() as { artifacts: Array<{ title: string }> };
    return detail.artifacts[0].title;
  };
  await t.test('normal titles remain visible and searchable', async () => {
    for (const title of [
      'CLI/MCP (list / show / runs)', 'cloudcli roz task list/show/runs', '容量/成本分析', '前端/后端联调',
      '评审 1/2', '2026/12/26 周报', 'v1/v2 兼容', '修复 token 过期刷新', '排查 API_KEY 鉴权失败',
      '支持 Bearer 鉴权', 'token refresh policy', 'API_KEY rotation guide', 'session-control-submission-dispatcher',
      '75c4f345-a071-4d64-880b-34f35cffd15c', 'check_status',
    ]) {
      taskTitle.run(title);
      artifactTitle.run(title);
      assert.equal((await list('/tasks?search=' + encodeURIComponent(title))).items[0]?.title, title);
      assert.equal(await artifact(), title);
    }
  });
  await t.test('paths and credential values cannot be returned or probed by search', async () => {
    for (const title of [
      '/private/a', 'copy /Users/private/dir', '查看：/var/private', 'path="/private dir"', 'copy ~/private',
      './private', '../private', 'C:\\private\\dir', '\\\\server\\private', 'file:///private', 'https://private',
      'Bearer private', 'Authorization Basic private', 'API_KEY private', 'token: private', 'password：private',
      '--token private', '--secret private', '--api-key private', '--password private', 'private\x1b[32m',
      key.apiKey, 'sk-private', 'ghp_private', 'AKIA0123456789ABCDEF', 'secret ' + 'a'.repeat(64),
    ]) {
      taskTitle.run(title);
      artifactTitle.run(title);
      assert.equal((await list('/tasks')).items[0].title, '[REDACTED]');
      assert.equal(await artifact(), '[REDACTED]');
      const needle = title.includes('private') ? 'private' : title.slice(-8);
      assert.deepEqual((await list('/tasks?search=' + encodeURIComponent(needle))).items, []);
    }
  });
  apiKeysDb.toggleApiKey(1, Number(key.id), false);
  assert.equal((await get('/tasks')).status, 401);
});
