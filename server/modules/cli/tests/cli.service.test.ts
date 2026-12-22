import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';
import { stripAnsiSequences } from '@/shared/utils.js';

import type { CliCommandFamilyName } from '../cli-command-framework.js';
import { createCliService } from '../cli.service.js';
import { createCliApplication } from '../index.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const applicationRoot = path.resolve(testDirectory, '..', '..', '..', '..');

function createHarness(modifiedAt?: Date) {
  const logMessages: string[] = [];
  const errorMessages: string[] = [];
  const environment: CliEnvironment = {};
  const output: CliOutput = {
    log: (message = '') => logMessages.push(message),
    error: (message = '') => errorMessages.push(message),
  };
  let serverStarts = 0;
  let sandboxArguments: string[] = [];
  let sessionCall: { argumentsList: string[]; family: CliCommandFamilyName } | null = null;
  const service = createCliService({
    applicationRoot: '/application',
    defaultDatabasePath: '/home/user/.cloudcli/auth.db',
    homeDirectory: '/home/user',
    packageMetadata: {
      version: '1.2.3',
      homepage: 'https://cloudcli.example',
      bugsUrl: 'https://cloudcli.example/issues',
    },
    environment,
    fileSystem: {
      pathExists: () => Boolean(modifiedAt),
      getFileStats: () => ({ size: 0, modifiedAt: modifiedAt ?? new Date(0) }),
    },
    output,
    sandboxService: {
      execute: async (argumentsList) => {
        sandboxArguments = argumentsList;
        return 7;
      },
    },
    runSessionCommand: async (argumentsList, family) => {
      sessionCall = { argumentsList, family };
      return 9;
    },
    getLatestPackageVersion: async () => '1.2.3',
    updateGlobalPackage: () => undefined,
    startServer: async () => {
      serverStarts += 1;
    },
    startBrowserUseMcp: async () => undefined,
  });

  return {
    service,
    environment,
    logMessages,
    errorMessages,
    getServerStarts: () => serverStarts,
    getSandboxArguments: () => sandboxArguments,
    getSessionCall: () => sessionCall,
  };
}

test('status shows database modification time on a 00–23 clock', async () => {
  const harness = createHarness(new Date(2026, 0, 1, 0, 5));
  assert.equal(await harness.service.run(['status']), 0);
  assert.match(harness.logMessages.join('\n'), /Modified: .*00:05:00/);
});

test('applies CLI options to the injected environment before starting the server', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run([
    '--port',
    '8080',
    '--database-path=/data/app.db',
  ]);

  assert.equal(exitCode, 0);
  assert.equal(harness.environment.SERVER_PORT, '8080');
  assert.equal(harness.environment.DATABASE_PATH, '/data/app.db');
  assert.equal(harness.getServerStarts(), 1);
});

test('passes only sandbox arguments to the injected sandbox service', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['sandbox', 'ls']);

  assert.equal(exitCode, 7);
  assert.deepEqual(harness.getSandboxArguments(), ['ls']);
});

test('returns a failure code for an unknown command without exiting the process', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['unknown']);

  assert.equal(exitCode, 1);
  assert.match(harness.errorMessages[0], /Unknown command: unknown/);
});

test('routes session and schedule subcommands including leading global flags', async () => {
  const harness = createHarness();

  const sessionCode = await harness.service.run(['--port', '8080', 'session', 'list', '--output', 'tsv']);
  assert.equal(sessionCode, 9);
  assert.equal(harness.environment.SERVER_PORT, '8080');
  assert.deepEqual(harness.getSessionCall(), {
    argumentsList: ['list', '--output', 'tsv'],
    family: 'session',
  });

  const scheduleCode = await harness.service.run(['--port=9090', 'schedule', '--help']);
  assert.equal(scheduleCode, 9);
  assert.equal(harness.environment.SERVER_PORT, '9090');
  assert.deepEqual(harness.getSessionCall(), {
    argumentsList: ['--help'],
    family: 'schedule',
  });
});

test('preserves top-level help and sandbox argument delegation ahead of session token', async () => {
  const harness = createHarness();

  const helpCode = await harness.service.run(['--help', 'session', 'list']);
  assert.equal(helpCode, 0);
  assert.equal(harness.getSessionCall(), null);
  assert.match(harness.logMessages.join('\n'), /CloudCLI - Command Line Tool/);

  const sandboxCode = await harness.service.run(['sandbox', 'session']);
  assert.equal(sandboxCode, 7);
  assert.deepEqual(harness.getSandboxArguments(), ['session']);
  assert.equal(harness.getSessionCall(), null);
});

test('public barrel createCliApplication().run supports session and schedule subcommands', async () => {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const app = createCliApplication();
    assert.equal(await app.run(['session', '--help']), 0);
    assert.equal(await app.run(['schedule', '--help']), 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  const output = chunks.join('');
  assert.match(output, /Usage: cloudcli session <command>/);
  assert.match(output, /Usage: cloudcli schedule <command>/);
});

test('cli.ts fast path handles global flags before session and schedule subcommands', () => {
  const runCli = (args: string[]) => execFileSync(
    process.execPath,
    [
      path.join(applicationRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      '--tsconfig',
      path.join(applicationRoot, 'server', 'tsconfig.json'),
      path.join(applicationRoot, 'server', 'modules', 'cli', 'cli.ts'),
      ...args,
    ],
    { cwd: applicationRoot, encoding: 'utf8', timeout: 30_000 },
  );

  assert.match(runCli(['--port', '8080', 'session', '--help']), /Usage: cloudcli session <command>/);
  assert.match(runCli(['--port=8080', 'schedule', '--help']), /Usage: cloudcli schedule <command>/);
});

test('status prints the upload size cap the server will enforce', async () => {
  const uploadLimitLine = async (value?: string) => {
    const harness = createHarness();
    if (value !== undefined) {
      harness.environment.UPLOAD_MAX_FILE_SIZE_MB = value;
    }
    assert.equal(await harness.service.run(['status']), 0);
    return stripAnsiSequences(harness.logMessages.find((line) => line.includes('UPLOAD_MAX_FILE_SIZE_MB')) ?? '').trim();
  };

  assert.equal(await uploadLimitLine(), 'UPLOAD_MAX_FILE_SIZE_MB: 200 (default)');
  assert.equal(await uploadLimitLine(' 300 '), 'UPLOAD_MAX_FILE_SIZE_MB: 300');
  assert.equal(await uploadLimitLine('1GB'), 'UPLOAD_MAX_FILE_SIZE_MB: 1GB (invalid, using 200)');
});
