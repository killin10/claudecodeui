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
import { searchConversations } from '@/modules/providers/index.js';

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

test('Side Chat inspection uses thread titles, searches archived messages and enforces exclusions on each page', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  const db = getConnection();
  try {
    db.exec(`INSERT INTO users(id, username, password_hash) VALUES (1,'one','x'),(2,'two','x');
      INSERT INTO roz_threads(id,owner,title,created_at,updated_at,archived_at) VALUES
        ('a',1,'Review live',1,1,NULL),('b',1,'Review sk-archived',1,1,2),
        ('c',1,'Review excluded',1,1,NULL),('d',2,'Review foreign',1,1,NULL);
      INSERT INTO sessions(session_id,provider,user_id,custom_name,isArchived) VALUES
        ('live','antigravity',1,'old',0),('past','antigravity',1,'old',1),
        ('hidden','antigravity',1,'old',0),('other','pi',NULL,'old',0),
        ('ordinary','pi',1,'unrelated',1),('foreign','pi',2,'Review foreign',0);
      INSERT INTO roz_sessions(id,owner,generation,is_current,directory,model,session_id,thread_id) VALUES
        ('one',1,1,1,'/live','m','live','a'),('two',1,1,0,'/past','m','past','b'),
        ('three',1,1,1,'/hidden','m','hidden','c'),('four',2,1,1,'/other','m','other','d');
      INSERT INTO session_extensions(session_id,digest_excluded) VALUES ('hidden',1)`);
    for (const sessionId of ['live', 'past', 'hidden']) {
      const base = { sessionId, provider: 'antigravity' as const, timestamp: new Date().toISOString() };
      sessionMessagesDb.save({ ...base, id: '1', kind: 'text', role: 'user', content: 'needle sk-sensitive' });
      sessionMessagesDb.save({ ...base, id: '2', kind: 'text', role: 'assistant', content: 'reply' });
    }
    const ids = (result: { sessions: { sessionId: string }[] }) => result.sessions.map(s => s.sessionId).sort();
    for (const input of [{}, { kind: 'all' }, { kind: 'roz_side' }])
      assert.deepEqual(ids(rozSessionReader.list(1, input)), ['live', 'past']);
    assert.deepEqual(ids(rozSessionReader.list(1, { includeArchived: false })), ['live']);
    assert.deepEqual(ids(rozSessionReader.list(1, { kind: 'chat', includeArchived: true })), ['ordinary']);
    assert.deepEqual(ids(rozSessionReader.list(1, {}, true, 'a')), ['live']);
    assert.deepEqual(ids(rozSessionReader.list(1, {}, true)), []);
    const titles = await rozSessionReader.search(1, { query: 'Review', kind: 'roz_side' });
    assert.deepEqual(ids(titles), ['live', 'past']);
    assert.equal(titles.sessions.find(s => s.sessionId === 'past')?.title, 'Review [REDACTED]');
    const hits = await rozSessionReader.search(1, { query: 'needle' });
    assert.deepEqual(ids(hits), ['live', 'past']);
    for (const hit of hits.sessions) assert.deepEqual(hit.snippets, ['needle [REDACTED]']);
    const global = await searchConversations('needle', 20, null, null, null, 1);
    assert.ok(!global.results.some(project => project.sessions.some(s => s.sessionId === 'past')));
    const input = { sessionId: 'past', direction: 'forward', limit: 1 };
    const first = await rozSessionReader.read(1, input);
    assert.equal(first.link, '/roz?thread=b');
    assert.equal(first.title, 'Review [REDACTED]');
    assert.equal(first.messages[0].content, 'needle [REDACTED]');
    assert.equal(first.nextCursor, 1);
    const next = await rozSessionReader.read(1, { ...input, cursor: first.nextCursor });
    assert.equal(next.messages[0].content, 'reply');
    assert.equal(next.nextCursor, null);
    db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES ('past',1)");
    for (const sessionId of ['hidden', 'other', 'foreign', 'past'])
      await assert.rejects(rozSessionReader.read(1, { ...input, sessionId, cursor: 1 }), /not found/i);
    assert.deepEqual(ids(await rozSessionReader.search(1, { query: 'needle' })), ['live']);
    db.exec(`INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'one','{"digest":{"excludedProjects":["/private"]}}');
      INSERT INTO projects(project_id,project_path) VALUES('private','/private/chat');
      UPDATE sessions SET project_path='/private/chat' WHERE session_id='live'`);
    assert.deepEqual(ids(rozSessionReader.list(1, {})), []);
    db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES ('live',0)");
    assert.deepEqual(ids(rozSessionReader.list(1, {})), ['live']);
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
