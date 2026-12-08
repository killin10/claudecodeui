import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionExtensionsDb, sessionMessagesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { prepareAntigravityTerminal, recoverAntigravityTerminal } from '@/modules/providers/list/antigravity/antigravity-terminal.provider.js';

test('terminal handoff retains its checkpoint after a failed replay and imports identical consecutive prompts once', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-terminal-'));
  const previousPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(dir, 'test.db');
  const executable = path.join(dir, 'agy');
  const history = path.join(dir, 'history');
  const launch = () => ({ executable });
  try {
    await initializeDatabase();
    const owner = userDb.createUser('owner', 'unused').id;
    const id = 'chat';
    sessionsDb.createAppSession(id, 'antigravity', dir);
    sessionsDb.assignOwner(id, Number(owner));
    sessionsDb.assignProviderSessionId(id, 'native');
    await writeFile(executable, `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
lines.on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'initialize') send({id, result:{ protocolVersion:1, agentCapabilities:{loadSession:true} }});
  if (method === 'session/new') send({id,result:{sessionId:'new-native'}});
  if (method === 'session/load') {
    for (const text of JSON.parse(require('node:fs').readFileSync('history'))) {
      send({method:'session/update', params:{sessionId:JSON.parse(line).params.sessionId,update:{sessionUpdate:'user_message_chunk',content:{type:'text',text}}}});
    }
    send({id,result:{}});
  }
});
`, { mode: 0o700 });
    await writeFile(history, JSON.stringify(['old']));
    await assert.rejects(prepareAntigravityTerminal(id, dir, Number(owner) + 1, executable), /owned/);
    sessionsDb.setSessionPermissionMode(id, 'bypassPermissions');
    const handoff = await prepareAntigravityTerminal(id, dir, owner, executable);
    assert.deepEqual(handoff.args, ['--conversation', 'native', '--sandbox', '--dangerously-skip-permissions']);
    await assert.rejects(recoverAntigravityTerminal(id, launch), /Disconnect/);
    await writeFile(history, JSON.stringify(['diverged']));
    await assert.rejects(handoff.finish(), /transcript changed/);
    assert.ok(sessionExtensionsDb.getTerminalCheckpoint(id));
    await writeFile(history, JSON.stringify(['old', 'same', 'same']));
    await Promise.all([recoverAntigravityTerminal(id, launch), recoverAntigravityTerminal(id, launch)]);
    assert.equal(sessionExtensionsDb.getTerminalCheckpoint(id), undefined);
    assert.deepEqual((await sessionMessagesDb.fetchHistory(id)).messages.map(row => row.content), ['same', 'same']);
    sessionsDb.createAppSession('empty', 'antigravity', dir);
    sessionsDb.assignOwner('empty', Number(owner));
    await writeFile(history, '[]');
    await assert.rejects(prepareAntigravityTerminal('empty', dir, Number(owner) + 1, executable), /owned/);
    assert.equal(sessionsDb.getSessionById('empty')?.provider_session_id, null);
    const first = await prepareAntigravityTerminal('empty', dir, owner, executable);
    assert.deepEqual(first.args, ['--conversation', 'new-native']);
    assert.equal(sessionsDb.getSessionById('empty')?.provider_session_id, 'new-native');
    await writeFile(history, JSON.stringify(['first terminal prompt']));
    await first.finish();
    assert.deepEqual((await sessionMessagesDb.fetchHistory('empty')).messages.map(row => row.content), ['first terminal prompt']);
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test('terminal handoff checkpoint digest is insensitive to JSON key order and accepts legacy digests', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-terminal-canonical-'));
  const previousPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(dir, 'test.db');
  const executable = path.join(dir, 'agy');
  const history = path.join(dir, 'history');
  const launch = () => ({ executable });
  try {
    await initializeDatabase();
    const owner = userDb.createUser('canonical-owner', 'unused').id;
    const id = 'chat-canonical';
    sessionsDb.createAppSession(id, 'antigravity', dir);
    sessionsDb.assignOwner(id, Number(owner));
    sessionsDb.assignProviderSessionId(id, 'native-canonical');
    await writeFile(executable, `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
lines.on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (method === 'initialize') send({id, result:{ protocolVersion:1, agentCapabilities:{loadSession:true} }});
  if (method === 'session/load') {
    for (const update of JSON.parse(require('node:fs').readFileSync('history', 'utf8'))) {
      send({method:'session/update', params:{sessionId:params.sessionId, update}});
    }
    send({id,result:{}});
  }
});
`, { mode: 0o700 });

    // Initial replay uses one `_meta` key order; post-handoff replay uses a different key order for the same prefix event.
    await writeFile(history, JSON.stringify([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'prefix' }, _meta: { z: 1, a: 2 } },
    ]));
    const handoff = await prepareAntigravityTerminal(id, dir, owner, executable);
    await writeFile(history, JSON.stringify([
      { content: { text: 'prefix', type: 'text' }, _meta: { a: 2, z: 1 }, sessionUpdate: 'user_message_chunk' },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'after-reorder' } },
    ]));
    await handoff.finish();
    assert.deepEqual((await sessionMessagesDb.fetchHistory(id)).messages.map(row => row.content), ['after-reorder']);

    // Legacy checkpoint compatibility: an unsorted JSON.stringify digest stored by an older version still verifies.
    // The ACP SDK emits `content`, `_meta`, `sessionUpdate` (preserving `_meta` key insertion order),
    // so `_meta: { z: 1, a: 2 }` produces a different JSON.stringify hash than the canonical sorted hash.
    const legacySdkEvents = [
      { content: { text: 'prefix', type: 'text' }, _meta: { z: 1, a: 2 }, sessionUpdate: 'user_message_chunk' },
      { content: { text: 'after-reorder', type: 'text' }, sessionUpdate: 'user_message_chunk' },
    ];
    const legacyHash = createHash('sha256').update(JSON.stringify(legacySdkEvents)).digest('hex');
    const canonicalHash = createHash('sha256').update(JSON.stringify([
      { _meta: { a: 2, z: 1 }, content: { text: 'prefix', type: 'text' }, sessionUpdate: 'user_message_chunk' },
      { content: { text: 'after-reorder', type: 'text' }, sessionUpdate: 'user_message_chunk' },
    ])).digest('hex');
    assert.notEqual(legacyHash, canonicalHash);
    sessionExtensionsDb.startTerminalCheckpoint(id, 'native-canonical', legacySdkEvents.length, legacyHash);
    await writeFile(history, JSON.stringify([
      ...legacySdkEvents,
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'from-legacy-checkpoint' } },
    ]));
    await recoverAntigravityTerminal(id, launch);
    assert.deepEqual(
      (await sessionMessagesDb.fetchHistory(id)).messages.map(row => row.content),
      ['after-reorder', 'from-legacy-checkpoint'],
    );
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  }
});
