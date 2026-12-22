import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  sessionMessagesDb,
  sessionsDb,
} from '@/modules/database/index.js';

import { rozSessionReader } from '../roz-session-reader.service.js';

test('Roz inspection scopes searches, rejects unknown/private ids and redacts titles', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  const db = getConnection();
  try {
    db.exec(`INSERT INTO users(id, username, password_hash) VALUES(1,'one','x'),(2,'two','x');
      INSERT INTO sessions(session_id,provider,user_id,custom_name) VALUES
      ('visible','claude',NULL,'work sk-sensitive'),('private','antigravity',2,'work private'),
      ('main','pi',1,'work main'),('past','pi',1,'work past');
      INSERT INTO roz_sessions(id,owner,generation,is_current,directory,model,session_id) VALUES
      ('a',1,2,1,'/now','m','main'),('b',1,1,0,'/past','m','past');`);
    const listed = rozSessionReader.list(1, {});
    assert.equal(listed.total, 1);
    assert.equal(listed.sessions[0].title, 'work [REDACTED]');
    assert.equal(rozSessionReader.list(1, { includeMainHistory: true }).total, 2);
    const found = await rozSessionReader.search(1, { query: 'work' });
    assert.deepEqual(
      found.sessions.map((s) => s.link),
      ['/session/visible'],
    );
    assert.deepEqual(rozSessionReader.list(1, { offset: 100 }), { total: 1, sessions: [] });
    db.exec(
      "INSERT INTO sessions(session_id,provider,user_id,custom_name) VALUES('mine','antigravity',1,'mine')",
    );
    const base = { sessionId: 'mine', provider: 'antigravity' as const, timestamp: new Date().toISOString() };
    sessionMessagesDb.save({
      ...base,
      id: '1',
      kind: 'text',
      role: 'user',
      content:
        'Bearer abc sk-abc ghp_abc AKIA1234567890123456 https://test/?token=abc&key=abc -----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----',
    });
    sessionMessagesDb.save({
      ...base,
      id: '2',
      kind: 'tool_use',
      toolName: 'write',
      toolInput: { value: 'private tool details' },
    });
    sessionMessagesDb.save({ ...base, id: '3', kind: 'text', role: 'assistant', content: 'a'.repeat(5000) });
    const first = await rozSessionReader.read(1, { sessionId: 'mine', direction: 'forward', limit: 2 });
    assert.equal(first.nextCursor, 2);
    assert.equal(first.messages[0].content.match(/\[REDACTED\]/g)?.length, 7);
    assert.equal(first.messages[1].content, '[tool_use: write]');
    const rest = await rozSessionReader.read(1, {
      sessionId: 'mine',
      direction: 'forward',
      cursor: 2,
      maxCharsPerMessage: 8000,
    });
    assert.equal(rest.messages[0].content.length, 4000);
    assert.equal(rest.nextCursor, null);
    assert.equal(
      (await rozSessionReader.read(1, { sessionId: 'mine', limit: 1 })).messages[0].content.length,
      1500,
    );
    // Digest reads must advance past compaction metadata without feeding it back as conversation.
    sessionMessagesDb.save({ ...base, id: 'c', kind: 'text', role: 'assistant', compact: { phase: 'done' }, content: 'Context compacted' });
    sessionMessagesDb.save({ ...base, id: 'c:summary', kind: 'text', role: 'assistant', isCompactSummary: true, content: 'Internal summary' });
    sessionMessagesDb.save({ ...base, id: '4', kind: 'text', role: 'assistant', content: 'Next answer' });
    const page = await rozSessionReader.read(1, { sessionId: 'mine', direction: 'forward', cursor: 3, limit: 2 });
    assert.deepEqual(page.messages.map(msg => msg.content), ['', '']);
    assert.equal(page.nextCursor, 5);
    for (const sessionId of ['private', 'main', 'missing']) {
      await assert.rejects(rozSessionReader.read(1, { sessionId }), /not found/i);
    }
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('L2 digest forward cursors read Codex compressed rollouts', { skip: !zlib.zstdCompressSync }, async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  const root = await mkdtemp(path.join(os.tmpdir(), 'roz-codex-digest-'));
  try {
    await initializeDatabase();
    getConnection().exec("INSERT INTO users(id,username,password_hash) VALUES(1,'one','x')");
    const file = path.join(root, 'rollout-digest.jsonl.zst');
    await writeFile(file, zlib.zstdCompressSync(['first', 'second'].map(message => JSON.stringify({
      type: 'event_msg', payload: { type: 'user_message', message },
    })).join('\n')));
    sessionsDb.createSession('digest', 'codex', root, 'Digest', undefined, undefined, file);
    const input = { sessionId: 'digest', direction: 'forward', limit: 1 };
    const page = await rozSessionReader.read(1, input);
    assert.equal(page.messages[0].content, 'first');
    assert.equal(page.nextCursor, 1);
    const next = await rozSessionReader.read(1, { ...input, cursor: page.nextCursor });
    assert.equal(next.messages[0].content, 'second');
    assert.equal(next.nextCursor, null);
  } finally {
    closeConnection();
    await rm(root, { recursive: true, force: true });
  }
});
