import assert from 'node:assert/strict';
import test from 'node:test';

import { closeConnection, digestQueueDb, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { resetDigestRuntimeState, rozDigestService, sweepDigests } from '../roz-digest.service.js';
import { DEFAULT_ROZ_DIGEST } from '../../../../shared/roz.js';

test.beforeEach(resetDigestRuntimeState);

test('worker advances only consumed messages, rolls up open items and charges actual model calls', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO sessions(session_id,provider_session_id,provider,updated_at) VALUES('chat','native-chat','pi',datetime('now','-1 hour'))`);
    db.prepare('INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,?,?)').run(
      'a',
      JSON.stringify({ digest: { ...DEFAULT_ROZ_DIGEST, enabled: true, model: 'old', maxPerHour: 2 },
        auxiliary: { provider: 'pi', model: 'test', effort: 'medium' } }),
    );
    let running = true,
      modelCalls = 0;
    const transcript = ['Please prepare the weekly report with decisions and outstanding work.'];
    const io = {
      running: async () => running,
      read: async (_owner: number, args: Record<string, unknown>) => ({
        link: '/session/chat',
        total: transcript.length,
        nextCursor: null,
        messages: transcript
          .slice(Number(args.cursor))
          .map((content) => ({ kind: 'text' as const, role: 'user' as const, timestamp: 'now', content })),
      }),
      draft: async (_config: unknown, prompt: string) => {
        assert.deepEqual(_config, { provider: 'pi', model: 'test', effort: 'medium' });
        modelCalls++;
        if (modelCalls === 2) {
          assert.ok(prompt.includes('write report'));
          assert.ok(!prompt.includes(transcript[0]));
        }
        return (
          '```json\n' +
          JSON.stringify({
            summary: 'weekly',
            topics: ['周报'],
            decisions: [],
            artifacts: [],
            openItems: modelCalls === 1 ? ['write report'] : [],
          }) +
          '\n```'
        );
      },
    };
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 0);
    running = false;
    await sweepDigests(1, 7, io);
    assert.equal(rozDigestService.list(1, { onlyOpenItems: true }).items.length, 1);
    const [item] = rozDigestService.list(1, {}).items;
    assert.deepEqual(item.topics, ['周报']);
    assert.deepEqual(item.decisions, []);
    assert.deepEqual(item.artifacts, []);
    assert.ok(!Object.hasOwn(item, 'details'));
    transcript.push('Done.');
    db.exec("UPDATE sessions SET updated_at=datetime('now','-2 hours')");
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 1);
    db.exec("UPDATE sessions SET updated_at=datetime('now','-4 hours','-1 minute')");
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 2);
    assert.equal(rozDigestService.list(1, { onlyOpenItems: true }).items.length, 0);
    assert.deepEqual(db.prepare('SELECT source_msg_count,digest_version FROM session_digests').get(), {
      source_msg_count: 2,
      digest_version: 2,
    });
    assert.equal(rozDigestService.status(1).hourlyUsed, 2);
    db.exec("INSERT INTO sessions(session_id,provider_session_id,provider,updated_at) VALUES('another','native-another','pi',datetime('now','-1 hour'))");
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 2);
    db.exec("DELETE FROM sessions WHERE session_id='chat'");
    assert.equal(db.prepare('SELECT * FROM session_digests').get(), undefined);
    assert.deepEqual(rozDigestService.list(1, {}).items, []);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('roll-up checkpoints stay private across the five-slice cap, hourly limit and cancellation', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO sessions(session_id,provider_session_id,provider,updated_at) VALUES('long','native-long','pi',datetime('now','-1 hour'));
      INSERT INTO session_digests(session_id,owner,source_updated_at,status,digest_version,last_cursor_value,summary)
        SELECT session_id,1,updated_at,'ready',1,'24','legacy noise' FROM sessions;`);
    db.exec("UPDATE session_digests SET updated_at='2000-01-01T00:00:00.000Z'");
    db.prepare('INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,?,?)').run(
      'a', JSON.stringify({ digest: { ...DEFAULT_ROZ_DIGEST, enabled: true, model: 'test', maxPerHour: 6 } }),
    );
    const cursors: number[] = [];
    let calls = 0;
    let controller = new AbortController();
    let abort = false;
    let running = false;
    const io = {
      running: async () => running,
      read: async (_owner: number, args: Record<string, unknown>) => {
        cursors.push(Number(args.cursor));
        return { link: '/session/long', total: 24, nextCursor: null,
          messages: Array.from({ length: 24 - Number(args.cursor) }, () => ({
            kind: 'text' as const, role: 'user' as const, timestamp: 'now', content: 'x'.repeat(4000),
          })) };
      },
      draft: async (_settings: unknown, prompt: string) => {
        assert.ok(prompt.length <= 16000);
        assert.ok(!prompt.includes('legacy noise'));
        const slice = cursors.at(-1)! / 3 + 1;
        const status = rozDigestService.status(1);
        assert.equal(status.running, true);
        assert.equal(status.activeJob?.sessionId, 'long');
        assert.equal(status.activeJob?.cursor, cursors.at(-1));
        assert.equal(status.activeJob?.total, 24);
        if (slice > 1) assert.ok(prompt.includes('slice ' + (slice - 1)));
        calls++;
        if (abort) controller.abort();
        return JSON.stringify({ summary: 'slice ' + slice, topics: [], decisions: [], artifacts: [], openItems: [] });
      },
    };
    const state = () => db.prepare('SELECT status,source_msg_count FROM session_digests').get();
    const sweep = () => sweepDigests(1, 7, io, () => true, 3, controller.signal);
    await sweep();
    assert.equal(rozDigestService.status(1).recentEvents[0].outcome, 'partial');
    assert.equal(rozDigestService.status(1).activeJob, null);
    assert.equal(rozDigestService.status(1).running, false);
    assert.deepEqual(cursors, [0, 3, 6, 9, 12]);
    assert.deepEqual(state(), { status: 'pending', source_msg_count: 15 });
    assert.deepEqual(rozDigestService.list(1, {}).items, []);
    await sweep();
    assert.equal(calls, 6);
    assert.deepEqual(state(), { status: 'pending', source_msg_count: 18 });
    resetDigestRuntimeState();
    const restarted = rozDigestService.status(1);
    assert.equal(restarted.hourlyUsed, 1); // One recently updated session, despite six pre-restart calls.
    assert.equal(restarted.lastRunAt, null);
    assert.equal(restarted.lastError, null);
    abort = true;
    await sweep();
    assert.deepEqual(state(), { status: 'pending', source_msg_count: 18 });
    running = true;
    abort = false;
    controller = new AbortController();
    await sweep();
    assert.equal(calls, 7);
    running = false;
    await sweep();
    assert.deepEqual(state(), { status: 'ready', source_msg_count: 24 });
    assert.equal(rozDigestService.list(1, {}).items[0].summary, 'slice 8');
    assert.deepEqual(digestQueueDb.candidates(1, 7, 30), []);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('digest limits reject one-over outputs with a specific retryable error, and accept the exact budget', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO sessions(session_id,provider_session_id,provider,updated_at) VALUES('limits','native-limits','pi',datetime('now','-1 hour'))`);
    db.prepare('INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,?,?)').run(
      'a', JSON.stringify({ digest: { ...DEFAULT_ROZ_DIGEST, enabled: true, model: 'test', maxPerHour: 20 } }),
    );
    const empty = { summary: 'x'.repeat(600), topics: [], decisions: [], artifacts: [], openItems: [] };
    const full = { ...empty, topics: Array(4).fill('x'.repeat(200)), decisions: Array(5).fill(''),
      artifacts: Array(6).fill(''), openItems: Array(5).fill('') };
    const padding = 1800 - JSON.stringify(full).length;
    full.decisions[0] = 'x'.repeat(200);
    full.decisions[1] = 'x'.repeat(padding - 200);
    assert.equal(JSON.stringify(full).length, 1800);
    const invalid: Array<[object, RegExp]> = [
      [{ corrections: ['Use the read-only API'] }, /exactly the five/],
      [{ summary: 'x'.repeat(601) }, /600/],
      [{ topics: Array(5).fill('') }, /topics.*4/],
      [{ decisions: Array(6).fill('') }, /decisions.*5/],
      [{ artifacts: Array(7).fill('') }, /artifacts.*6/],
      [{ openItems: Array(6).fill('') }, /openItems.*5/],
      [{ topics: ['x'.repeat(201)] }, /200/],
      [{ ...full, openItems: ['x','','','',''] }, /1800/],
    ];
    const sweep = (output: object) => sweepDigests(1, 7, {
      running: async () => false,
      read: async () => ({ total: 1, nextCursor: null, link: '/session/limits', messages: [
        { role: 'user', kind: 'text', timestamp: 'now', content: 'x'.repeat(50) },
      ] }),
      draft: async () => JSON.stringify(output),
    });
    for (const [extra, error] of invalid) {
      await sweep({ ...empty, ...extra });
      const row = db.prepare('SELECT status,last_error FROM session_digests').get() as { status: string; last_error: string };
      assert.equal(row.status, 'pending');
      assert.match(row.last_error, error);
      assert.deepEqual(rozDigestService.list(1, {}).items, []);
      db.exec('UPDATE session_digests SET next_retry_at=NULL,retry_count=0');
    }
    await sweep(full);
    assert.equal(rozDigestService.list(1, {}).items[0].summary.length, 600);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
