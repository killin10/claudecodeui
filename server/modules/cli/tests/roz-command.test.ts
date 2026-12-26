import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { parseFamilyCommand } from '../cli-command-framework.js';
import { ROZ_COMMAND_FAMILY } from '../roz-command.js';

test('only named, read-only Roz task commands are accepted', () => {
  for (const args of ['task create', 'task delete', 'task approve', 'task deliver', 'memory update', 'artifact read',
    'task show id', 'task runs', 'task show --task-id ..', 'task show --task-id a/b', 'task list --owner 2',
    'task list --search a --search b', 'task runs --task-id a --before-run b --starting-token c', 'constructor']) {
    assert.throws(() => parseFamilyCommand(args.split(' '), ROZ_COMMAND_FAMILY), { exitCode: 2 }, args);
  }
});

test('roz CLI uses the shared client, auto-pagination, local projection and exit codes', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'roz-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    requests.push(req.method + ' ' + url.pathname + '?' + url.searchParams);
    if (req.headers['x-api-key'] !== 'private') res.writeHead(401).end('{}');
    else if (url.pathname.endsWith('/denied')) res.writeHead(403).end('{}');
    else if (url.pathname.endsWith('/missing')) res.writeHead(404).end('{}');
    else if (url.pathname.endsWith('/runs')) res.end(JSON.stringify({ items: [{ id: 'r' }], beforeRun: 'r' }));
    else if (url.pathname.endsWith('/tasks')) {
      const next = url.searchParams.has('startingToken');
      res.end(JSON.stringify({ items: [{ id: next ? 'two' : 'one' }], nextToken: next ? null : 'opaque' }));
    } else res.end('{"revision":1}');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'server/modules/cli/cli.ts', ...args], {
      env: { ...process.env, HOME: home, CLOUDCLI_API_KEY: 'private', CLOUDCLI_ENDPOINT: endpoint,
        DATABASE_PATH: path.join(home, 'never.db'), TSX_TSCONFIG_PATH: 'server/tsconfig.json' },
    });
  const help = (await cli('roz', '--help')).stdout;
  assert.match(help, /Usage: cloudcli roz/);
  assert.doesNotMatch(help, /session|delete|message-file/i);
  const result = await cli('roz', 'task', 'list', '--search', 'a b', '--query', 'items[].id', '--debug');
  assert.deepEqual(JSON.parse(result.stdout), ['one', 'two']);
  assert.doesNotMatch(result.stderr, /private|a b|opaque/);
  assert.deepEqual(requests, ['GET /api/roz-read/v1/tasks?search=a+b&maxItems=100',
    'GET /api/roz-read/v1/tasks?search=a+b&maxItems=100&startingToken=opaque']);
  const runs = await cli('roz', 'task', 'runs', '--task-id', 'x', '--before-run', 'old', '--max-items', '1');
  assert.deepEqual(JSON.parse(runs.stdout), { items: [{ id: 'r' }], nextToken: 'r' });
  assert.match(requests.at(-1)!, /^GET .*\/tasks\/x\/runs\?beforeRun=old&maxItems=1$/);
  assert.match((await cli('--port', '8080', 'roz', 'task', 'show', '--task-id', 'x', '--output', 'table')).stdout, /revision\s+1/);
  await assert.rejects(cli('roz', 'task', 'show', '--task-id', 'missing'), { code: 3 });
  await assert.rejects(cli('roz', 'task', 'delete'), { code: 2 });
  await assert.rejects(cli('roz', 'task', 'show', '--task-id', 'denied'), { code: 4 });
  assert.equal(requests.length, 6);
  assert.ok(!(await readdir(home)).includes('never.db'));
});
