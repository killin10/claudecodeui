import assert from 'node:assert/strict';
import test from 'node:test';

import { closeConnection, digestQueueDb, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { agentDigestService, sweepDigests } from '../agent-digest.service.js';
import { DEFAULT_AGENT_DIGEST } from '../../../../shared/personal-agent.js';

test('worker advances only consumed messages, rolls up open items, observes idle gate and persists its budget', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO sessions(session_id,provider,updated_at) VALUES('chat','pi',datetime('now','-1 hour'))`);
    db.prepare('INSERT INTO agent_assistants(owner,identity,settings) VALUES(1,?,?)').run(
      'a',
      JSON.stringify({ digest: { ...DEFAULT_AGENT_DIGEST, enabled: true, model: 'test', maxPerHour: 2 } }),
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
    assert.equal(agentDigestService.list(1, { onlyOpenItems: true }).items.length, 1);
    transcript.push('Done.');
    db.exec("UPDATE sessions SET updated_at=datetime('now','-2 hours')");
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 1);
    db.exec("UPDATE sessions SET updated_at=datetime('now','-4 hours','-1 minute')");
    await sweepDigests(1, 7, io);
    assert.equal(modelCalls, 2);
    assert.equal(agentDigestService.list(1, { onlyOpenItems: true }).items.length, 0);
    assert.deepEqual(db.prepare('SELECT source_msg_count,digest_version FROM session_digests').get(), {
      source_msg_count: 2,
      digest_version: 2,
    });
    assert.equal(digestQueueDb.reserve(1, 2), false);
    db.exec("DELETE FROM sessions WHERE session_id='chat'");
    assert.equal(db.prepare('SELECT * FROM session_digests').get(), undefined);
    assert.equal(db.prepare('SELECT * FROM activity_index_fts').get(), undefined);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
