import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

import type { RozDetail, RozTask, RozTaskPage } from '../../../../shared/roz.js';

test('the slim list counts every visible task, pages tied timestamps and searches beyond the legacy limit', async t => {
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  t.after(closeConnection);
  const db = getConnection();
  db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x'),(2,'two','x')`);
  const add = db.prepare(`INSERT INTO roz_tasks(id,owner,title,status,updated,requirement,criteria,approval,model)
    VALUES(?, ?, ?, ?, ?, 'private prompt', 'criteria', 0, 'standard')`);
  for (let n = 251; n >= 1; n--) {
    add.run(String(n), 1, 'History ' + n, n % 2 ? 'completed' : 'stopped', 500 - Math.floor(n / 7));
  }
  add.run('foreign', 2, 'History 250', 'completed', 999);
  add.run('gone', 1, 'History 250', 'completed', 999);
  add.run('attention', 1, 'Question', 'queued', 1);
  add.run('scheduled', 1, 'Recurring', 'paused', 2);
  add.run('active', 1, 'Working', 'running', 3);
  db.exec(`UPDATE roz_tasks SET deletion=2 WHERE id='gone';
    UPDATE roz_tasks SET summary='Café 100%_ok', cwd='/some/Place', model='DeepModel', provider='pi' WHERE id='250';
    INSERT INTO roz_interactions(id,owner,task_id,prompt) VALUES('q',1,'attention','Ready?');
    INSERT INTO roz_triggers(id,owner,task_id,cron) VALUES('tr',1,'scheduled','15 7 * * *')`);

  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { user: { id: 1 } }); next(); }, rozRouter());
  app.use(((err, _req, res, _next) => res.sendStatus(err.statusCode ?? 500)) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const get = (path: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${path}`);
  const list = async (params = '') => {
    const response = await get('task-list?' + params);
    assert.equal(response.status, 200);
    const page = await response.json() as RozTaskPage;
    for (const item of page.items) {
      assert.ok(!('requirement' in item) && !('criteria' in item));
    }
    return page;
  };
  const first = await list();
  assert.deepEqual(first.items.map(item => item.id), ['active', 'scheduled', 'attention']);
  assert.equal(first.closedCount, 251);
  assert.deepEqual(first.counts, { all: 254, active: 1, scheduled: 1, attention: 1, closed: 251 });
  for (const filter of ['scope=closed', 'query=history']) {
    const ids: string[] = [];
    do {
      const page = await list(filter + '&offset=' + ids.length);
      assert.equal(page.total, 251);
      assert.equal(page.items.length, Math.min(30, 251 - ids.length));
      ids.push(...page.items.map(item => item.id));
      assert.equal(page.nextOffset, ids.length < 251 ? ids.length : null);
    } while (ids.length < 251);
    assert.deepEqual(ids, Array.from({ length: 251 }, (_, i) => String(i + 1)));
  }
  for (const term of ['history 250', 'CAFÉ 100%_', '/some/place', 'PI', 'deepmodel', 'ready?', '15 7 * * *']) {
    const page = await list('query=' + encodeURIComponent(term));
    assert.equal(page.total, 1, term);
    assert.equal(page.items[0].id, term === 'ready?' ? 'attention' : term.startsWith('15') ? 'scheduled' : '250');
  }
  assert.equal((await list('query=private')).total, 0);
  assert.equal((await list('query=' + encodeURIComponent("' OR 1=1 --"))).total, 0);
  assert.equal((await list('query=history&scope=active')).total, 0);
  assert.equal((await get('task-list?offset=-1')).status, 400);
  assert.equal((await get('task-list?scope=unknown')).status, 400);
  const legacy = await (await get('tasks')).json() as RozTask[];
  assert.equal(legacy.length, 200);
  assert.equal(legacy[0].requirement, 'private prompt');
  assert.equal((await (await get('tasks/250')).json() as RozDetail).task.requirement, 'private prompt');

  for (let i = 1; i <= 211; i++) add.run('live-' + i, 1, 'History live ' + i, 'running', i);
  assert.equal((await list()).items.length, 214);
  const boundary = await list('query=history&offset=210');
  assert.equal(boundary.total, 462);
  assert.equal(boundary.counts.active, 211);
  assert.deepEqual(boundary.items.slice(0, 3).map(item => item.id), ['live-1', '1', '2']);
  assert.equal((await list('query=history&scope=closed&offset=249')).items[0].id, '250');
});
