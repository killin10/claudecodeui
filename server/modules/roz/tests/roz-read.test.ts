import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { apiKeysDb, closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

test('Roz API keys read scoped task diagnostics without database writes', async t => {
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  t.after(closeConnection);
  const db = getConnection();
  assert.equal(db.name, ':memory:');
  db.exec(`
    INSERT INTO users(username,password_hash) VALUES ('one','x'), ('two','x');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,summary,cwd,status) VALUES
      ('mine',1,'Release','private requirement','criteria',0,'m',200,'等待确认','/Users/private','waiting'),
      ('old',1,'Earlier release','private','',0,'m',100,'','','completed'),
      ('foreign',2,'Other','private','',0,'m',300,'','','completed'),
      ('gone',1,'Deleted','private','',0,'m',400,'','','completed');
    UPDATE roz_tasks SET deletion=2 WHERE id='gone';
    INSERT INTO roz_interactions(id, owner, task_id, prompt) VALUES ('q',1,'mine','是否重试？');
    INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES
      ('a','mine',1,'Index','private artifact'),('b','foreign',1,'Other index','other body'),
      ('c','mine',2,'/Users/private/report','body');
    INSERT INTO sessions(session_id,provider,user_id) VALUES ('chat','pi',1);
    INSERT INTO roz_triggers(id,owner,task_id,spec_json,sensor_state) VALUES
      ('watch',1,'mine','{"sensor":{"command":["private command"]}}',
       '{"cursor":{"private":1},"lease":{"id":"private lease"},"failures":1,"alerted":true,"recent":[
        {"at":"2026-01-02","durationMs":30,"status":"error","reason":"BAD_EXIT","newEvents":0},
        {"at":"2026-01-01","durationMs":20,"status":"queued","reason":"new_events","newEvents":1,"runId":"b"}]}');
    INSERT INTO roz_sessions(id,owner,task_id,model,directory,report_token) VALUES ('s',1,'mine','m','/private','secret');
    INSERT INTO roz_runs(id,seq,owner,task_id,revision,roz_session_id,model,input,error,capability,state,created_at) VALUES
      ('a',1,1,'mine',1,'s','m','private input','连接失败：ECONNREFUSED /tmp/run.sock','secret','failed','2026-01-01'),
      ('b',1,1,'mine',1,'s','m','private input','','secret','succeeded','2026-01-01');
    UPDATE roz_runs SET session_id='chat', trigger_id='watch', scheduled_for='2026-01-01',
      started_at='2026-01-01T00:00:01Z', finished_at='2026-01-01T00:00:02Z' WHERE id='b';
    INSERT INTO roz_sensor_events VALUES ('watch','private-key','b',1000);
    INSERT INTO roz_timeline_entries(owner,subject_task_id,run_id,entry_kind,role,body) VALUES
      (1,'mine','b','task_event','progress','正在部署'),
      (1,'mine','b','task_event','question','是否重试？'),
      (1,'mine','a','task_event','issue','服务不可用'),
      (1,'old','b','task_event','delivery','private old'),
      (1,'mine','b','message','user','private message'),
      (2,'foreign','b','task_event','delivery','private other');
  `);
  const key = apiKeysDb.createApiKey(1, 'reader');
  const other = apiKeysDb.createApiKey(2, 'reader');
  const ordinary = apiKeysDb.createApiKey(1, 'ordinary');
  // Exercise the real mount points: a user key alone cannot enter the Web router.
  // eslint-disable-next-line boundaries/no-unknown
  const { mountForkAuthenticatedRoutes, mountForkPublicRoutes } = await import('../../../fork-bootstrap.js');
  const app = express();
  mountForkPublicRoutes(app, []);
  mountForkAuthenticatedRoutes(app, (_req, res) => { res.sendStatus(401); }, []);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string, apiKey = key.apiKey, method = 'GET') =>
    fetch(url + '/api/roz-read/v1' + path, { method, headers: { 'x-api-key': apiKey } });
  const changes = () => db.prepare('SELECT total_changes()').pluck().get();
  const initial = changes();
  assert.equal((await fetch(url + '/api/roz-read/v1/tasks')).status, 401);
  assert.equal((await get('/tasks', ordinary.apiKey)).status, 200);
  for (const path of ['/api/roz/tasks/mine', '/api/roz/tasks/mine/commands']) {
    const result = await fetch(url + path, {
      method: path.endsWith('commands') ? 'POST' : 'GET', headers: { 'x-api-key': key.apiKey },
    });
    assert.equal(result.status, 401);
  }
  assert.equal((await get('/tasks', 'secret')).status, 401);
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
    updated: 200, latestSessionId: 'chat', latestSessionRunState: 'succeeded', latestReviewSessionId: null,
    summary: '等待确认', question: '是否重试？',
    sensor: { failures: 1, alerted: true, recent: [
      { at: '2026-01-02', durationMs: 30, status: 'error', reason: 'BAD_EXIT', newEvents: 0 },
      { at: '2026-01-01', durationMs: 20, status: 'queued', reason: 'new_events', newEvents: 1, runId: 'b' },
    ] },
    artifacts: [{ id: 'c', version: 2, title: '/Users/private/report' }, { id: 'a', version: 1, title: 'Index' }],
    link: '/roz/tasks/mine',
  });
  const runs = '/tasks/mine/runs?maxItems=1';
  const first = await (await get(runs)).json() as { items: Record<string, unknown>[]; beforeRun: string };
  assert.equal(first.beforeRun, 'b');
  assert.partialDeepStrictEqual(first.items[0], {
    id: 'b', runId: 'b', state: 'succeeded', status: 'succeeded', role: 'executor', sessionId: 'chat',
    createdAt: '2026-01-01', startedAt: '2026-01-01T00:00:01Z', finishedAt: '2026-01-01T00:00:02Z',
    triggerKind: 'cron', scheduledFor: '2026-01-01', error: '', summary: '是否重试？', artifactCount: 0,
    sensorEventCount: 1,
    probe: { at: '2026-01-01', durationMs: 20, status: 'queued', reason: 'new_events', newEvents: 1, runId: 'b' },
  });
  assert.deepEqual((first.items[0].events as { kind: string; body: string }[]).map(e => [e.kind, e.body]),
    [['question', '是否重试？'], ['progress', '正在部署']]);
  const last = await (await get(runs + '&beforeRun=b')).json() as { items: Record<string, unknown>[]; beforeRun: string | null };
  assert.equal(last.beforeRun, null);
  assert.partialDeepStrictEqual(last.items[0], { id: 'a', status: 'failed', sessionId: null, probe: null,
    error: '连接失败：ECONNREFUSED /tmp/run.sock', summary: '服务不可用' });
  assert.doesNotMatch(JSON.stringify([first, last]), /secret|private|capability/i);
  assert.deepEqual(await (await get(runs + '&beforeRun=unknown')).json(), { items: [], beforeRun: null });
  assert.equal(changes(), initial);
  await t.test('diagnostics preserve auth errors, business keys and non-secret fields on the same line', async () => {
    const message = [
      'A valid x-api-key is required.', 'HTTP 401: authorization failed for user',
      '排查 /api/health Bearer 鉴权 https://tickets.test/work/32', 'commit ' + 'b'.repeat(40), 'a'.repeat(64),
      'Cookie expired, please sign in', 'Basic auth failed', 'basic check failed',
      'event_key: mr-123, status: failed', 'primary_key: id', 'cache_key: abc', 'report_key: def',
      '{"status":401,"auth":false,"message":"upstream timeout"}', 'Token：已过期，请重新登录', 'oauth: refresh failed',
    ].join('\n');
    db.prepare("UPDATE roz_tasks SET summary=? WHERE id='mine'").run(message);
    db.prepare("UPDATE roz_runs SET error=? WHERE id='a'").run(message);
    const show = await (await get('/tasks/mine')).json() as { summary: string };
    const page = await (await get(runs + '&beforeRun=b')).json() as { items: { error: string }[] };
    assert.equal(show.summary, message);
    assert.equal(page.items[0].error, message);
  });
  await t.test('redacts credentials before clipping without hiding normal diagnostics', async () => {
    const text = [
      'HTTP 503: https://host/path?token=hidden1',
      'Authorization: Basic hidden2', 'Cookie: sid=hidden3; auth=hidden4',
      'Set-Cookie: session=hidden5', 'X-API-Key: hidden6', 'CLOUDCLI_API_KEY=hidden7',
      '{"accessToken":"hidden8"}', '--password hidden9', 'OPENAI_API_KEY="hidden10 with spaces"',
      'DB_PASSWORD=hidden11', 'Bearer hidden12', 'https://admin:hidden13@host/',
      'export AWS_SECRET_ACCESS_KEY=hidden14', key.apiKey, 'report_token=' + 'a'.repeat(64),
      'X-Api-Key hidden16', 'Cookie sid=hidden17', '--access-token hidden18', 'api key: hidden19',
      'JWT_SIGNING_KEY=hidden20', 'DB_PASS=hidden21', 'GITHUB_TOKEN_FILE=hidden22',
      'SESSION_COOKIE=hidden23', 'PROXY_AUTHORIZATION=hidden24', 'x-auth-token: hidden25',
      '{"token":"hidden26","message":"retry later"}', 'DB_PASSWORD="hidden27 with spaces" reason=busy',
      '--token hidden28 --retry 2', 'Authorization: Bearer hidden29', 'Basic dXNlcjpwYXNzd29yZA==',
      '{"Cookie":"sid=hidden30; id=hidden31","message":"cookie rejected"}',
      'Authorization=Basic hidden32', 'Cookie=session=hidden33; sid=hidden34',
      'TOKEN="hidden35 interrupted', 'CLOUDCLI_API_KEY=hidden36&hidden37',
      '重试失败：超时 check_status lock_timeout',
    ].join('\n');
    db.prepare("UPDATE roz_tasks SET summary=? WHERE id='mine'").run(text);
    db.prepare("UPDATE roz_interactions SET prompt=? WHERE id='q'").run(text);
    db.prepare("UPDATE roz_runs SET error=? WHERE id='a'").run(text);
    db.prepare("UPDATE roz_triggers SET sensor_state=json_set(sensor_state,'$.recent[0].reason',?) WHERE id='watch'")
      .run('token=hidden15');
    db.prepare(`INSERT INTO roz_timeline_entries(owner,subject_task_id,run_id,entry_kind,role,body)
      VALUES (1,'mine','a','task_event','delivery',?)`).run(text + 'x'.repeat(10000));
    const show = await (await get('/tasks/mine')).json() as { summary: string; question: string };
    const page = await (await get(runs + '&beforeRun=b')).json() as {
      items: { error: string; events: { body: string }[] }[];
    };
    const { rozService } = await import('../roz.service.js');
    const full = rozService.detail(1, 'mine');
    assert.doesNotMatch(JSON.stringify([full.task.summary, full.task.question, full.runs]), /hidden/);
    assert.equal(rozService.taskList(1, 'hidden', 'all', 0, 10).total, 0);
    const serialized = JSON.stringify([show, page]);
    assert.doesNotMatch(serialized, /hidden|with spaces|private (?:input|artifact|other|requirement)|a{64}/);
    assert.ok(!serialized.includes(key.apiKey));
    for (const value of [show.summary, show.question, page.items[0].error, page.items[0].events[0].body]) {
      assert.match(value, /HTTP 503: https:\/\/host/);
      assert.doesNotMatch(value, /dXNlcjpwYXNzd29yZA/);
      assert.match(value, /"message":"retry later"/);
      assert.match(value, /reason=busy/);
      assert.match(value, /--retry 2/);
      assert.match(value, /"message":"cookie rejected"/);
      assert.match(value, /重试失败：超时 check_status lock_timeout/);
      assert.ok(value.length <= 4096);
    }
  });
  await t.test('missing or invalid sensor history does not break task or run diagnostics', async () => {
    for (const state of [{}, { recent: null }, { recent: 'legacy' }, { recent: {} }, { recent: [null, {}] }]) {
      db.prepare("UPDATE roz_triggers SET sensor_state=? WHERE id='watch'").run(JSON.stringify(state));
      const show = await get('/tasks/mine');
      const page = await get(runs);
      assert.equal(show.status, 200);
      assert.equal(page.status, 200);
      assert.partialDeepStrictEqual(await show.json(), { sensor: { recent: [] } });
      assert.partialDeepStrictEqual(await page.json(), { items: [{ id: 'b', probe: null, sensorEventCount: 1 }] });
    }
  });
  await t.test('events are bounded per run and do not replace the latest executor with a reviewer', async () => {
    db.exec(`
      INSERT INTO sessions(session_id,provider,user_id) VALUES ('review','pi',1);
      INSERT INTO roz_sessions(id,owner,task_id,role,model,directory) VALUES ('s2',1,'mine','reviewer','m','/review');
      INSERT INTO roz_runs(id,seq,owner,task_id,revision,roz_session_id,model,input,state,session_id)
        VALUES ('r',2,1,'mine',2,'s2','m','private','active','review');
    `);
    const report = db.prepare(`INSERT INTO roz_timeline_entries(owner,subject_task_id,run_id,entry_kind,role,body)
      VALUES (1,'mine','r','task_event','progress',?)`);
    for (let i = 0; i < 11; i++) report.run('step ' + i);
    const detail = await (await get('/tasks/mine')).json();
    assert.partialDeepStrictEqual(detail, {
      latestSessionId: 'chat', latestSessionRunState: 'succeeded', latestReviewSessionId: 'review',
    });
    const result = await (await get(runs)).json() as {
      items: { role: string; events: { body: string }[] }[]; beforeRun: string;
    };
    assert.equal(result.beforeRun, 'r');
    assert.equal(result.items[0].role, 'reviewer');
    assert.deepEqual(result.items[0].events.map(e => e.body), Array.from({ length: 10 }, (_, i) => 'step ' + (10 - i)));
  });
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
      '75c4f345-a071-4d64-880b-34f35cffd15c', 'check_status', '排查 /api/health 延迟', 'Basic auth 兼容性',
      'https://work.test/123?view=full&event_key=ok', 'C:\\private\\dir', '\\\\server\\private', './private',
      'commit ' + 'a'.repeat(40), 'a'.repeat(64), 'path="/private dir"', '/Users/private/path',
    ]) {
      taskTitle.run(title);
      artifactTitle.run(title);
      assert.equal((await list('/tasks?search=' + encodeURIComponent(title))).items[0]?.title, title);
      assert.equal(await artifact(), title);
    }
  });
  await t.test('search and task/artifact labels expose only the safe parts of mixed titles', async () => {
    const { rozService } = await import('../roz.service.js');
    db.exec("UPDATE roz_tasks SET cwd='/repo', summary='' WHERE id='mine'; UPDATE roz_interactions SET prompt='Ready?' WHERE id='q'");
    for (const [credential, needle] of [
      ['Bearer private', 'private'], ['Authorization Basic private', 'private'], ['API_KEY private', 'private'],
      ['Authorization: Bot private', 'private'], ['Authorization: Custom-v2 private', 'private'],
      ['token: private', 'private'], ['password：private', 'private'], ['--token private', 'private'],
      ['--secret private', 'private'], ['--api-key private', 'private'], ['--password private', 'private'],
      [key.apiKey, key.apiKey.slice(-12)], ['sk-private', 'private'], ['ghp_private', 'private'],
      ['AKIA0123456789ABCDEF', '0123456789'], ['secret ' + 'b'.repeat(64), 'b'.repeat(16)],
      ['-----BEGIN RSA PRIVATE KEY-----\nprivate\n-----END RSA PRIVATE KEY-----', 'private'],
      ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMiJ9.private', 'private'],
      ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpw'], ['Cookie: sid=private; id=more-private', 'private'],
      ['https://site.test/?access_token=private&view=1', 'private'], ['?X-Amz-Signature=private&view=1', 'private'],
      ['Bearer pri\x1b[32mvate', 'private'], ['https://user:private@site.test/', 'private'],
    ]) {
      const title = 'Trace42 ' + credential + ' /api/health';
      taskTitle.run(title);
      artifactTitle.run(title);
      const visible = (await list('/tasks?search=Trace42')).items[0]?.title;
      assert.match(visible, /^Trace42 .*\[REDACTED\].* \/api\/health$/);
      assert.ok(!visible.includes(needle));
      assert.equal(await artifact(), visible);
      assert.deepEqual((await list('/tasks?search=' + encodeURIComponent(needle))).items, []);
      assert.equal(rozService.list(1, { query: 'Trace42' })[0].title, visible);
      assert.equal(rozService.list(1, { query: needle }).length, 0);
      assert.equal(rozService.taskList(1, 'Trace42', 'all', 0, 10).items[0].title, visible);
      assert.equal(rozService.taskList(1, needle, 'all', 0, 10).total, 0);
    }
  });
  apiKeysDb.toggleApiKey(1, Number(key.id), false);
  assert.equal((await get('/tasks')).status, 401);
});
