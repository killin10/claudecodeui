import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acpChatDb, closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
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
  if (method === 'session/load') {
    for (const text of JSON.parse(require('node:fs').readFileSync('history'))) {
      send({method:'session/update', params:{sessionId:'native',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text}}}});
    }
    send({id,result:{}});
  }
});
`, { mode: 0o700 });
    await writeFile(history, JSON.stringify(['old']));
    await assert.rejects(prepareAntigravityTerminal(id, dir, Number(owner) + 1, executable), /owned/);
    const handoff = await prepareAntigravityTerminal(id, dir, owner, executable);
    assert.throws(() => recoverAntigravityTerminal(id, launch), /Disconnect/);
    await writeFile(history, JSON.stringify(['diverged']));
    await assert.rejects(handoff.finish(), /transcript changed/);
    assert.ok(acpChatDb.terminalCheckpoint(id));
    await writeFile(history, JSON.stringify(['old', 'same', 'same']));
    await Promise.all([recoverAntigravityTerminal(id, launch), recoverAntigravityTerminal(id, launch)]);
    assert.equal(acpChatDb.terminalCheckpoint(id), undefined);
    assert.deepEqual((await acpChatDb.fetchHistory(id)).messages.map(row => row.content), ['same', 'same']);
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  }
});
