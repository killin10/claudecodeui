import assert from 'node:assert/strict';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  sessionMessagesDb,
} from '@/modules/database/index.js';

import { agentSessionReader } from '../agent-session-reader.service.js';

test('assistant inspection scopes searches, rejects unknown/private ids and redacts titles', async () => {
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  const db = getConnection();
  try {
    db.exec(`INSERT INTO users(id, username, password_hash) VALUES(1,'one','x'),(2,'two','x');
      INSERT INTO sessions(session_id,provider,user_id,custom_name) VALUES
      ('visible','claude',NULL,'work sk-sensitive'),('private','antigravity',2,'work private'),
      ('main','pi',1,'work main'),('past','pi',1,'work past');
      INSERT INTO agent_sessions(id,owner,generation,is_current,directory,model,session_id) VALUES
      ('a',1,2,1,'/now','m','main'),('b',1,1,0,'/past','m','past');`);
    const listed = agentSessionReader.list(1, {});
    assert.equal(listed.total, 1);
    assert.equal(listed.sessions[0].title, 'work [REDACTED]');
    assert.equal(agentSessionReader.list(1, { includeMainHistory: true }).total, 2);
    const found = await agentSessionReader.search(1, { query: 'work' });
    assert.deepEqual(
      found.sessions.map((s) => s.link),
      ['/session/visible'],
    );
    assert.deepEqual(agentSessionReader.list(1, { offset: 100 }), { total: 1, sessions: [] });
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
    const first = await agentSessionReader.read(1, { sessionId: 'mine', direction: 'forward', limit: 2 });
    assert.equal(first.nextCursor, 2);
    assert.equal(first.messages[0].content.match(/\[REDACTED\]/g)?.length, 7);
    assert.equal(first.messages[1].content, '[tool_use: write]');
    const rest = await agentSessionReader.read(1, {
      sessionId: 'mine',
      direction: 'forward',
      cursor: 2,
      maxCharsPerMessage: 8000,
    });
    assert.equal(rest.messages[0].content.length, 4000);
    assert.equal(rest.nextCursor, null);
    assert.equal(
      (await agentSessionReader.read(1, { sessionId: 'mine', limit: 1 })).messages[0].content.length,
      1500,
    );
    for (const sessionId of ['private', 'main', 'missing']) {
      await assert.rejects(agentSessionReader.read(1, { sessionId }), /not found/i);
    }
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
