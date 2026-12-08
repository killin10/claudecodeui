import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

test('git init does not run when repository validation fails for an execution error', async () => {
  const commands: string[][] = [];
  const spawnProcess = ((_command: string, args: string[]) => {
    commands.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => child.emit('error', Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    })));
    return child;
  }) as Parameters<typeof createGitRouter>[0]['spawnProcess'];
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const router = createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    generateProviderCommitMessage: unexpectedProvider,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/git', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/git/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1' }),
    });
    const body = await response.json() as { success: boolean; error: string };
    assert.equal(body.success, false);
    assert.match(body.error, /permission denied/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.deepEqual(commands, [['rev-parse', '--is-inside-work-tree']]);
});

test('delete branch parses force and uses Git force deletion', async () => {
  const commands: string[][] = [];
  const spawnProcess = ((_command: string, args: string[]) => {
    commands.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      if (args.includes('--is-inside-work-tree')) child.stdout.write('true\n');
      if (args.includes('--show-toplevel')) child.stdout.write('/workspace/repo\n');
      if (args.includes('--show-current')) child.stdout.write('main\n');
      if (args.includes('-D')) child.stdout.write('Deleted branch feature/unmerged.\n');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  }) as Parameters<typeof createGitRouter>[0]['spawnProcess'];
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const router = createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    generateProviderCommitMessage: unexpectedProvider,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/git', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/git/delete-branch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', branch: 'feature/unmerged', force: true }),
    });
    const body = await response.json() as { success: boolean; output: string };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.match(body.output, /Deleted branch/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.deepEqual(commands.at(-1), ['branch', '-D', '--', 'feature/unmerged']);
});

test('delete branch rejects a non-boolean force value before running Git', async () => {
  const spawnProcess = (() => {
    throw new Error('Git must not run for invalid input');
  }) as Parameters<typeof createGitRouter>[0]['spawnProcess'];
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const router = createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    generateProviderCommitMessage: unexpectedProvider,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/git', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/git/delete-branch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', branch: 'feature/unmerged', force: 'yes' }),
    });
    const body = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.equal(body.error, 'force must be a boolean');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('generate-commit-message prefers the persisted session model over the client model and falls back when absent', async () => {
  const spawnProcess = ((_command: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      if (args.includes('--is-inside-work-tree')) child.stdout.write('true\n');
      if (args.includes('--show-toplevel')) child.stdout.write('/workspace/repo\n');
      if (args.includes('--porcelain')) child.stdout.write('M  src/app.ts\n');
      if (args[0] === 'diff') child.stdout.write('diff --git a/src/app.ts b/src/app.ts\n+const x = 1;\n');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  }) as Parameters<typeof createGitRouter>[0]['spawnProcess'];

  const claudeModels: Array<string | undefined> = [];
  const codexCalls: Array<{ sessionId?: string; model?: string }> = [];
  const sessionModels: Record<string, string | null> = {
    'claude-sess': 'claude-opus-4-6',
    'codex-sess': 'gpt-5.4-codex',
    'empty-sess': null,
  };
  const router = createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    resolveSessionModelById: (sessionId) => sessionModels[sessionId] ?? null,
    generateProviderCommitMessage: async (_provider, _prompt, _cwd, sessionId, model) => {
      codexCalls.push({ sessionId, model });
      return 'feat(git): resolve session model';
    },
    queryClaude: async (_prompt, options, writer) => {
      claudeModels.push(options.model as string | undefined);
      writer.send({ kind: 'text', role: 'assistant', content: 'feat(git): use active session model' });
    },
    queryCursor: async (): Promise<never> => { throw new Error('unexpected cursor call'); },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/git', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const postGenerate = async (payload: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/git/generate-commit-message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: 'project-1', files: ['src/app.ts'], stagedOnly: true, ...payload }),
      });
      return { status: response.status, body: await response.json() as { message?: string; error?: string } };
    };

    const claudeFromSession = await postGenerate({ provider: 'claude', sessionId: 'claude-sess', model: 'client-stale' });
    assert.equal(claudeFromSession.status, 200);
    assert.equal(claudeFromSession.body.message, 'feat(git): use active session model');

    const claudeFallbackClient = await postGenerate({ provider: 'claude', sessionId: 'empty-sess', model: 'claude-haiku-4-5' });
    assert.equal(claudeFallbackClient.status, 200);

    const claudeFallbackDefault = await postGenerate({ provider: 'claude' });
    assert.equal(claudeFallbackDefault.status, 200);

    const codexFromSession = await postGenerate({ provider: 'codex', sessionId: 'codex-sess', model: 'client-stale' });
    assert.equal(codexFromSession.status, 200);
    assert.equal(codexFromSession.body.message, 'feat(git): resolve session model');

    const codexFallbackClient = await postGenerate({ provider: 'codex', sessionId: 'empty-sess', model: 'gpt-5-mini' });
    assert.equal(codexFallbackClient.status, 200);

    assert.deepEqual(claudeModels, ['claude-opus-4-6', 'claude-haiku-4-5', 'sonnet']);
    assert.deepEqual(codexCalls, [
      { sessionId: 'codex-sess', model: 'gpt-5.4-codex' },
      { sessionId: 'empty-sess', model: 'gpt-5-mini' },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
