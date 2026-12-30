import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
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
  const run = { id: 'r', runId: 'r', status: 'failed', role: 'executor', sessionId: 'chat', createdAt: '2026-01-01',
    error: 'connect failed', summary: 'checking', events: [{ kind: 'progress', body: 'checking' }] };
  const show = { revision: 1, status: 'waiting', latestSessionId: 'chat', latestSessionRunState: 'failed',
    question: 'Retry?', summary: 'checking', sensor: { recent: [{ reason: 'BAD_EXIT' }] } };
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    requests.push(req.method + ' ' + url.pathname + '?' + url.searchParams);
    if (req.headers['x-api-key'] !== 'private') res.writeHead(401).end('{}');
    else if (url.pathname.endsWith('/disabled')) res.writeHead(401).end('{}');
    else if (url.pathname.endsWith('/missing')) res.writeHead(404).end('{}');
    else if (url.pathname.endsWith('/runs')) res.end(JSON.stringify({ items: [run], beforeRun: 'r' }));
    else if (url.pathname.endsWith('/tasks')) {
      const next = url.searchParams.has('startingToken');
      res.end(JSON.stringify({ items: [{ id: next ? 'two' : 'one' }], nextToken: next ? null : 'opaque' }));
    } else res.end(JSON.stringify(show));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'server/modules/cli/cli.ts', ...args], {
      env: { ...process.env, HOME: home, CLOUDCLI_API_KEY: 'private', CLOUDCLI_ENDPOINT: endpoint,
        DATABASE_PATH: ':memory:', TSX_TSCONFIG_PATH: 'server/tsconfig.json' },
    });
  const help = (await cli('roz', '--help')).stdout;
  assert.match(help, /Usage: cloudcli roz/);
  assert.match(help, /own tasks/i);
  assert.match(help, /sessionId/);
  assert.doesNotMatch(help, /disabled by default|delete|message-file/i);
  const result = await cli('roz', 'task', 'list', '--search', 'a b', '--query', 'items[].id', '--debug');
  assert.deepEqual(JSON.parse(result.stdout), ['one', 'two']);
  assert.doesNotMatch(result.stderr, /private|a b|opaque/);
  assert.deepEqual(requests, ['GET /api/roz-read/v1/tasks?search=a+b&maxItems=100',
    'GET /api/roz-read/v1/tasks?search=a+b&maxItems=100&startingToken=opaque']);
  const runs = await cli('roz', 'task', 'runs', '--task-id', 'x', '--before-run', 'old', '--max-items', '1', '--output', 'json');
  assert.deepEqual(JSON.parse(runs.stdout), { items: [run], nextToken: 'r' });
  assert.match(requests.at(-1)!, /^GET .*\/tasks\/x\/runs\?beforeRun=old&maxItems=1$/);
  const task = (command: string, ...args: string[]) =>
    cli('--port', '8080', 'roz', 'task', command, '--task-id', 'x', ...args);
  assert.deepEqual(JSON.parse((await task('show', '--output', 'json')).stdout), show);
  assert.deepEqual(JSON.parse((await task('show', '--query', 'sensor.recent[].reason')).stdout), ['BAD_EXIT']);
  const showTable = (await task('show', '--output', 'table')).stdout;
  assert.match(showTable, /waiting.*chat.*Retry\?/);
  assert.doesNotMatch(showTable, /\{|\[/);
  const limited = ['--max-items', '1'];
  const projected = await task('runs', ...limited, '--query', 'items[].events[].body');
  assert.deepEqual(JSON.parse(projected.stdout), ['checking']);
  const table = (await task('runs', ...limited, '--output', 'table')).stdout;
  assert.match(table, /2026-01-01.*failed.*chat.*connect failed/);
  assert.doesNotMatch(table, /events|checking|\{|\[/);
  assert.match((await task('runs', ...limited, '--output', 'table', '--query', 'items[].events[].body')).stdout, /^checking\n$/);
  await assert.rejects(cli('roz', 'task', 'show', '--task-id', 'missing'), { code: 3 });
  await assert.rejects(cli('roz', 'task', 'delete'), { code: 2 });
  await assert.rejects(cli('roz', 'task', 'show', '--task-id', 'disabled'), { code: 4 });
  assert.equal(requests.length, 11);
});
