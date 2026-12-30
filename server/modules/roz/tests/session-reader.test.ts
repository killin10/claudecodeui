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
import { redactSessionText } from '@/shared/index.js';

import { rozSessionReader } from '../roz-session-reader.service.js';

test('redaction preserves adjacent fields and is stable across repeated previews', () => {
  for (const clean of ['Bearer 鉴权', 'Bearer token refresh', 'Basic auth', 'Bearer /api/health', 'API_KEY rotation guide',
    'https://host/path?event_key=test&tab=2', 'C:\\work\\repo', 'commit ' + '0'.repeat(64)]) {
    assert.equal(redactSessionText(clean), clean);
  }
  for (const input of [
    "Cookie: sid='hidden value'; id=hidden", 'cookie =id=hidden; sid=hidden', 'Authorization: Basic "hidden"',
    'Cookie: sid=; other=hidden', 'SET_COOKIE=a=hidden; id=hidden', 'cookie=hidden; sid=hidden',
    'https://work.test/?next=https://host.test/?key=hidden&view=1', 'https://user:a@hidden@host.test/',
    JSON.stringify({ message: '{"token":"hidden","cookie":"sid=hidden"}' }), 'API Key hidden123456',
    'Authorization: ApiKey hidden', 'Authorization: Digest username="hidden", response="hidden"',
    'Bearer token=hidden', 'Bearer "hidden"', 'API_KEY hidden', 'API_KEY "hidden"', 'Bearer -hidden',
    'Basic "dXNlcjpoaWRkZW4="', 'https://work.test/?key=hidden&view=1', 'Authorization: Bearer hidden', 'password：hidden', 'password：隐藏密码',
    'password=`hidden value`', 'DB_PASSWORD="hidden value"', 'password=hidden&hidden',
    'https://user:hidden@host/?%74oken=hidden&X-Amz-Signature=hidden&view=1',
    'https://host/?sig=hidden&key=hidden&access_token=hidden&view=1',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nhidden\n-----END OPENSSH PRIVATE KEY-----',
  ]) {
    const masked = redactSessionText(input + ' /api/health');
    assert.doesNotMatch(masked, /hidden|隐藏密码|value|dXNlcj/);
    assert.match(masked, /\[REDACTED\].* \/api\/health$/);
    if (input.includes('view=1')) assert.ok(masked.includes('&view=1'));
    assert.equal(redactSessionText(masked), masked);
  }
  const link = '[工单](https://host/?view=1&token=hidden) 后续';
  assert.equal(redactSessionText(link), '[工单](https://host/?view=1&token=[REDACTED]) 后续');
  assert.equal(redactSessionText('Authorization: Bot hidden /api/health'), '[REDACTED] /api/health');
  assert.equal(redactSessionText('Authorization: hidden /api/health'), 'Authorization: [REDACTED] /api/health');
  assert.equal(redactSessionText('{"Authorization":"Bearer hidden","ok":"yes"}'),
    '{"Authorization":"[REDACTED]","ok":"yes"}');
});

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
    assert.equal(listed.total, 3);
    assert.equal(listed.sessions.find(s => s.sessionId === 'visible')?.title, 'work [REDACTED]');
    assert.equal(rozSessionReader.list(1, { includeMainHistory: false }).total, 1);
    const found = await rozSessionReader.search(1, { query: 'work' });
    assert.deepEqual(
      found.sessions.map((s) => s.sessionId).sort(),
      ['main', 'past', 'visible'],
    );
    assert.deepEqual(rozSessionReader.list(1, { offset: 100 }), { total: 3, sessions: [], nextOffset: null });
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
    const long = rest.messages[0];
    assert.equal(long.messageIndex, 2);
    assert.equal(long.totalChars, 5000);
    assert.equal(long.truncated, true);
    assert.equal(long.nextCharOffset, 4000);
    const tail = await rozSessionReader.read(1, { sessionId: 'mine', messageIndex: long.messageIndex, charOffset: long.nextCharOffset });
    assert.equal(tail.messages[0].content, 'a'.repeat(1000));
    assert.equal(tail.messages[0].nextCharOffset, null);
    assert.equal(tail.messages[0].truncated, false);
    assert.equal(tail.messages[0].messageId, long.messageId);
    await assert.rejects(rozSessionReader.read(1, { sessionId: 'mine', charOffset: 5 }), /messageIndex/);
    await assert.rejects(rozSessionReader.read(1, { sessionId: 'mine', messageIndex: 3 }), /index/i);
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
    sessionMessagesDb.save({ ...base, id: 'tool', kind: 'tool_result', content: '🌊'.repeat(4200) + ' sk-secret tail' });
    const tools = { sessionId: 'mine', includeTools: true, maxCharsPerMessage: 4000 };
    const tool = (await rozSessionReader.read(1, { ...tools, limit: 1 })).messages[0];
    const end = await rozSessionReader.read(1, { ...tools, messageIndex: tool.messageIndex, charOffset: tool.nextCharOffset });
    assert.equal(tool.content + end.messages[0].content, '[tool_result: tool] ' + '🌊'.repeat(4200) + ' [REDACTED] tail');
    await assert.rejects(rozSessionReader.read(1, { sessionId: 'past' }), /history source/i);
    await assert.rejects(rozSessionReader.read(1, { sessionId: 'roz-main:2026-12-01' }), /CloudCLI session ID/i);
    for (const sessionId of ['private', 'missing']) {
      await assert.rejects(rozSessionReader.read(1, { sessionId }), /not found/i);
    }
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('Side Chat inspection uses thread titles, searches archived messages and separates digest exclusions from active reads', async () => {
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
    const all = ['hidden', 'live', 'ordinary', 'past'];
    const side = ['hidden', 'live', 'past'];
    assert.deepEqual(ids(rozSessionReader.list(1, {})), all);
    assert.deepEqual(ids(rozSessionReader.list(1, { kind: 'roz_side' })), side);
    assert.deepEqual(ids(rozSessionReader.list(1, { includeArchived: false })), ['hidden', 'live']);
    assert.deepEqual(ids(rozSessionReader.list(1, { kind: 'chat', includeArchived: true })), ['ordinary']);
    assert.deepEqual(ids(rozSessionReader.list(1, {}, true, 'a')), ['live']);
    assert.deepEqual(ids(rozSessionReader.list(1, {}, true)), all);
    const titles = await rozSessionReader.search(1, { query: 'Review', kind: 'roz_side' });
    assert.deepEqual(ids(titles), side);
    assert.equal(titles.sessions.find(s => s.sessionId === 'past')?.title, 'Review [REDACTED]');
    const hits = await rozSessionReader.search(1, { query: 'needle' });
    assert.deepEqual(ids(hits), side);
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
    for (const sessionId of ['hidden', 'past'])
      assert.equal((await rozSessionReader.read(1, { ...input, sessionId, cursor: 1 })).messages[0].content, 'reply');
    for (const sessionId of ['other', 'foreign'])
      await assert.rejects(rozSessionReader.read(1, { ...input, sessionId, cursor: 1 }), /not found/i);
    assert.deepEqual(ids(await rozSessionReader.search(1, { query: 'needle' })), side);
    db.exec(`INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'one','{"digest":{"excludedProjects":["/private"]}}');
      INSERT INTO projects(project_id,project_path) VALUES('private','/private/chat');
      UPDATE sessions SET project_path='/private/chat' WHERE session_id='live'`);
    const excluded = () => ids({sessions: rozSessionReader.list(1, {}).sessions.filter(s => s.digestExcluded)});
    assert.deepEqual(excluded(), side);
    db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES ('live',0)");
    assert.deepEqual(excluded(), ['hidden', 'past']);
    db.exec("UPDATE projects SET isArchived=1 WHERE project_id='private'");
    assert.deepEqual(ids(await rozSessionReader.search(1, { query: 'Review live' })), ['live']);
    assert.deepEqual(ids(await rozSessionReader.search(1, { query: 'needle', includeArchived: false })), ['hidden']);
    assert.deepEqual(ids(await rozSessionReader.search(1, { query: 'sk-sensitive' })), []);
    const pages: string[] = [];
    let cursor: number | null = 0;
    do {
      const page = await rozSessionReader.search(1, { query: 'needle', limit: 1, cursor });
      pages.push(...ids(page));
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(pages.sort(), side);
    const partial = await rozSessionReader.search(1, { query: 'absent' });
    assert.equal(partial.incomplete, true);
    assert.equal(partial.skipped, 1);
    assert.equal(partial.issues[0].sessionId, 'ordinary');
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('an empty search window still advances to matches beyond the provider snippet budget', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec("INSERT INTO users(id,username,password_hash) VALUES(1,'one','x')");
    const insert = db.prepare("INSERT INTO sessions(session_id,provider,user_id) VALUES(?,'antigravity',1)");
    for (let i = 0; i <= 100; i++) {
      const sessionId = String(i).padStart(3, '0');
      insert.run(sessionId);
      for (const id of ['1','2']) sessionMessagesDb.save({sessionId, provider:'antigravity', kind:'text', role:'user',
        id, timestamp:new Date().toISOString(), content:'common ' + (i === 100 ? 'unique' : 'ordinary')});
    }
    db.exec("UPDATE sessions SET updated_at='2026-01-01'");
    for (const query of ['common', 'unique']) {
      const first = await rozSessionReader.search(1, {query, limit:100});
      assert.equal(first.sessions.length, query === 'common' ? 100 : 0);
      assert.equal(first.nextCursor, 100);
      assert.equal(first.incomplete, true);
      const last = await rozSessionReader.search(1, {query, cursor:first.nextCursor});
      assert.equal(last.sessions[0].sessionId, '100');
      assert.equal(last.incomplete, false);
      assert.equal(last.nextCursor, null);
    }
  } finally {
    closeConnection();
  }
});

test('archived previous Main search reports partial transcript failures and keeps successful matches', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  const root = await mkdtemp(path.join(os.tmpdir(), 'roz-archived-'));
  try {
    await initializeDatabase();
    const db = getConnection();
    const file = path.join(root, 'old.jsonl');
    await writeFile(file, [
      JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'previous answer'}}),
      '{bad',
      JSON.stringify({type:'event_msg',payload:{type:'agent_reasoning',text:'hidden reasoning'}}),
    ].join('\n'));
    db.exec("INSERT INTO users(id,username,password_hash) VALUES(1,'one','x')");
    sessionsDb.createSession('old', 'codex', root, 'Earlier', undefined, undefined, file);
    db.exec(`UPDATE projects SET isArchived=1;
      UPDATE sessions SET isArchived=1;
      INSERT INTO roz_sessions(id,owner,generation,is_current,directory,model,session_id)
        VALUES('x',1,1,0,'/earlier','m','old')`);
    const search = (query: string) => rozSessionReader.search(1, { kind:'roz_main', query });
    const partial = await search('previous');
    assert.equal(partial.sessions[0].sessionId,'old');
    assert.equal(partial.incomplete,true);
    assert.equal(partial.issues[0].reason,'invalid_record');
    assert.equal(partial.partial, 1);
    assert.deepEqual((await search('hidden')).sessions, []);
    assert.equal((await rozSessionReader.read(1, {sessionId:'old'})).messages[0].content,'previous answer');
    assert.equal((await search('Earlier')).sessions[0].sessionId,'old');
  } finally {
    closeConnection();
    await rm(root, { recursive:true, force:true });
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
