import assert from 'node:assert/strict';
import test from 'node:test';

import { closeConnection, digestQueueDb, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { DEFAULT_ROZ_DIGEST } from '../../../../shared/roz.js';
import { resetDigestRuntimeState, rozDigestService, sweepDigests } from '../roz-digest.service.js';

test.beforeEach(resetDigestRuntimeState);

test('cold start seeds each owner once and releases a full window at the hour boundary', async (t) => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x'),(2,'two','x');
      INSERT INTO roz_profiles(owner,identity,settings)
        VALUES(1,'one','{"digest":{"enabled":true,"maxPerHour":1,"model":"test"}}');
      INSERT INTO sessions(session_id,provider,user_id,updated_at)
        VALUES('old','pi',1,datetime('now','-1 hour')),('recent','pi',1,datetime('now','-1 hour')),
        ('foreign','pi',2,datetime('now','-1 hour'));`);
    const seed = db.prepare('INSERT INTO session_digests(session_id,owner,updated_at) VALUES(?,?,?)');
    seed.run('old', 1, new Date(now - 3_600_000).toISOString());
    seed.run('recent', 1, new Date(now - 3_599_000).toISOString());
    seed.run('foreign', 2, new Date(now).toISOString());
    assert.equal(rozDigestService.status(1).hourlyUsed, 1);
    assert.equal(await sweepDigests(1), 0); // Full on the first sweep; no model or transcript read.
    db.exec("DELETE FROM session_digests WHERE session_id='recent'");
    assert.equal(rozDigestService.status(1).hourlyUsed, 1); // No re-seeding.
    t.mock.timers.tick(1_000);
    assert.equal(rozDigestService.status(1).hourlyUsed, 0);
    assert.equal(rozDigestService.status(2).hourlyUsed, 1);
    resetDigestRuntimeState();
    assert.equal(rozDigestService.status(1).lastRunAt, null);
    assert.equal(rozDigestService.status(1).hourlyUsed, 0);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('candidate admission, zero-token rules, bounded retries and manual retry respect owner and session privacy', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','unused'),(2,'two','unused');
      INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated) VALUES('t',1,'Task output','r','c',0,'m',1);`);
    db.prepare('INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,?,?)').run(
      'one',
      JSON.stringify({
        digest: { ...DEFAULT_ROZ_DIGEST, enabled: true, model: 'test', includeTaskSessions: false },
      }),
    );
    const source = db.prepare(
      "INSERT INTO sessions(session_id,provider,user_id,updated_at) VALUES(?,'pi',?,datetime('now','-1 hour'))",
    );
    for (const id of ['archived', 'main', 'task', 'excluded', 'short', 'broken', 'old', 'hot'])
      source.run(id, 1);
    source.run('foreign', 2);
    source.run('unassigned', null);
    db.exec("UPDATE sessions SET provider_session_id=session_id");
    source.run('shell', 1);
    db.exec(`UPDATE sessions SET isArchived=1 WHERE session_id='archived';
      UPDATE sessions SET updated_at=CURRENT_TIMESTAMP WHERE session_id='hot';
      UPDATE sessions SET updated_at=datetime('now','-8 days') WHERE session_id='old';
      INSERT INTO session_extensions(session_id,digest_excluded) VALUES('excluded',1);
      INSERT INTO roz_sessions(id,owner,session_id,task_id,directory,model) VALUES('m',1,'main',NULL,'/m','m'),('t',1,'task','t','/t','m');`);
    assert.deepEqual(
      digestQueueDb
        .candidates(1, 7, 30)
        .map((c) => c.id)
        .sort(),
      ['broken', 'short'],
    );
    const initial = rozDigestService.status(1);
    assert.equal(initial.lastRunAt, null);
    assert.equal(initial.coolingCount, 1);
    assert.equal(initial.excludedCount, 1);
    assert.equal(initial.pendingCount, 3);
    assert.ok(!rozDigestService.list(1, {}).pendingHotSessions.some(s => s.sessionId==='shell'));
    assert.equal(initial.lastError, null);
    assert.equal(initial.hourlyUsed, 0); // An exclusion is not a digest attempt.
    let calls = 0;
    const io = {
      running: async () => false,
      read: async (_owner: number, args: Record<string, unknown>) => ({
        total: 1,
        nextCursor: null,
        link: '/session/' + args.sessionId,
        messages: [
          {
            kind: 'text' as const,
            role: 'user' as const,
            timestamp: 'now',
            content:
              args.sessionId === 'short'
                ? 'hello'
                : 'Please review deployment decisions and the weekly report.',
          },
        ],
      }),
      draft: async () => {
        calls++;
        return 'malformed response';
      },
    };
    const state = () =>
      db
        .prepare(
          "SELECT status,next_retry_at AS next,last_error AS error FROM session_digests WHERE session_id='broken'",
        )
        .get() as { status: string; next: string | null; error: string };
    for (const [i, minutes] of [5, 20, 60].entries()) {
      const start = Date.now();
      await sweepDigests(1, 7, io);
      assert.equal(calls, i + 1);
      const status = rozDigestService.status(1);
      assert.equal(status.retryingCount,1);
      assert.match(status.lastError!, /valid JSON/);
      assert.ok(status.lastRunAt);
      assert.equal(status.hourlyUsed, initial.hourlyUsed + calls);
      assert.ok(Date.parse(state().next!) >= start + minutes * 60_000);
      assert.ok(Date.parse(state().next!) <= Date.now() + minutes * 60_000);
      assert.equal(state().status, 'pending');
      await sweepDigests(1, 7, io);
      assert.equal(calls, i + 1);
      db.exec("UPDATE session_digests SET next_retry_at=datetime('now','-1 minute') WHERE session_id='broken'");
    }
    await sweepDigests(1, 7, io);
    assert.equal(state().status, 'failed');
    await sweepDigests(1, 7, io);
    assert.equal(calls, 4);
    assert.deepEqual(
      db.prepare("SELECT model_used,source_msg_count FROM session_digests WHERE session_id='short'").get(),
      { model_used: 'rule', source_msg_count: 1 },
    );
    const activity = rozDigestService.list(1, {});
    assert.deepEqual(
      activity.items.map((row) => row.refId),
      ['short'],
    );
    assert.ok(activity.pendingHotSessions.some((s) => s.sessionId === 'hot'));
    assert.ok(
      !activity.pendingHotSessions.some((s) => ['main', 'task', 'excluded', 'archived'].includes(s.sessionId)),
    );
    assert.equal(rozDigestService.status(1).failedCount, 1);
    digestQueueDb.retry(2);
    assert.equal(state().status, 'failed');
    digestQueueDb.retry(1);
    assert.equal(state().status, 'pending');
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
