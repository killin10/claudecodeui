import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { CliEnvironment, CliOutput } from '@/shared/index.js';
import { stripAnsiSequences } from '@/shared/index.js';

import { createCliService } from '../cli.service.js';
import { createCliApplication } from '../index.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const applicationRoot = path.resolve(testDirectory, '..', '..', '..', '..');

function createHarness(options: {
  modifiedAt?: Date;
  getLatestPackageVersion?: () => Promise<string>;
  updateGlobalPackage?: () => void;
} = {}) {
  const { modifiedAt } = options;
  const logMessages: string[] = [];
  const errorMessages: string[] = [];
  const environment: CliEnvironment = {};
  const output: CliOutput = {
    log: (message = '') => logMessages.push(message),
    error: (message = '') => errorMessages.push(message),
  };
  let serverStarts = 0;
  let sandboxArguments: string[] = [];
  const skillCalls: string[][] = [];
  let sessionCall: string[] | null = null;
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
    runSkillCommand: (args) => { skillCalls.push(args); return 8; },
    runAutomationCommand: async (_family, argumentsList) => {
      sessionCall = argumentsList;
      return 9;
    },
    getLatestPackageVersion: options.getLatestPackageVersion ?? (async () => '1.2.3'),
    updateGlobalPackage: options.updateGlobalPackage ?? (() => undefined),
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
    skillCalls,
    getSessionCall: () => sessionCall,
  };
}

test('status shows database modification time on a 00–23 clock', async () => {
  const harness = createHarness({ modifiedAt: new Date(2026, 0, 1, 0, 5) });
  assert.equal(await harness.service.run(['status']), 0);
  assert.match(harness.logMessages.join('\n'), /Modified: .*00:05:00/);
});

test('help identifies info as an alias for status', async () => {
  const help = createHarness();
  assert.equal(await help.service.run(['--help']), 0);
  assert.match(help.logMessages.join('\n'), /info\s+Alias for status/i);
  assert.match(help.logMessages.join('\n'), /skill .*path.*install/i);
  const info = createHarness();
  const status = createHarness();
  assert.equal(await info.service.run(['info']), 0);
  assert.equal(await status.service.run(['status']), 0);
  assert.deepEqual(info.logMessages, status.logMessages);
});

test('update fails on a failed or invalid version check without claiming to be current', async t => {
  for (const getLatestPackageVersion of [async () => { throw new Error('offline'); }, async () => '']) {
    const updateGlobalPackage = t.mock.fn();
    const harness = createHarness({ getLatestPackageVersion, updateGlobalPackage });
    assert.equal(await harness.service.run(['update']), 1);
    assert.match(harness.errorMessages.join('\n'), /Could not check for updates/);
    assert.doesNotMatch(harness.logMessages.join('\n'), /latest version/i);
    assert.equal(updateGlobalPackage.mock.callCount(), 0);
  }
});

test('a failed background version check does not fail start', async () => {
  const harness = createHarness({ getLatestPackageVersion: async () => { throw new Error('offline'); } });
  assert.equal(await harness.service.run(['start']), 0);
  assert.equal(harness.getServerStarts(), 1);
  assert.deepEqual(harness.errorMessages, []);
});

test('update reports an installation failure and returns a nonzero exit code', async () => {
  const harness = createHarness({
    getLatestPackageVersion: async () => '1.2.4',
    updateGlobalPackage: () => { throw new Error('permission denied'); },
  });
  assert.equal(await harness.service.run(['update']), 1);
  assert.match(harness.errorMessages.join('\n'), /Update failed: permission denied/);
  assert.doesNotMatch(harness.logMessages.join('\n'), /Update complete/);
});

test('update succeeds when current or after installing a newer version', async t => {
  const updateGlobalPackage = t.mock.fn();
  const current = createHarness({ updateGlobalPackage });
  assert.equal(await current.service.run(['update']), 0);
  assert.match(current.logMessages.join('\n'), /Already on the latest version/);
  assert.equal(updateGlobalPackage.mock.callCount(), 0);

  const newer = createHarness({ getLatestPackageVersion: async () => '1.2.4', updateGlobalPackage });
  assert.equal(await newer.service.run(['update']), 0);
  assert.match(newer.logMessages.join('\n'), /Update complete/);
  assert.equal(updateGlobalPackage.mock.callCount(), 1);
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
  // A retired command's arguments must never run a top-level update or server start.
  for (const subcommand of ['update', 'start', 'session']) {
    assert.equal(await harness.service.run(['unknown', subcommand]), 1);
  }
  assert.equal(harness.getServerStarts(), 0);
  assert.equal(harness.getSessionCall(), null);
});

test('skill receives its own arguments only and rejects all leading service and unknown flags', async t => {
  const check = t.mock.fn(async () => '1.2.3');
  const h = createHarness({ getLatestPackageVersion: check });
  for (const prefix of [['--port', '8080'], ['-p', '80'], ['--port=80'], ['--database-path=/db'],
    ['--database-path', '/db'], ['--unknown'], ['-z'], ['--'], ['--force']]) {
    assert.equal(await h.service.run([...prefix, 'skill', 'install']), 2);
  }
  assert.deepEqual(h.environment, {});
  assert.deepEqual(h.skillCalls, []);
  assert.equal(await h.service.run(['skill', 'install', '--target', '/home/me/cloudcli']), 8);
  assert.equal(await h.service.run(['skill', '--help']), 8);
  assert.equal(await h.service.run(['sandbox', 'skill']), 7);
  assert.deepEqual(h.skillCalls, [['install', '--target', '/home/me/cloudcli'], ['--help']]);
  assert.equal(h.getServerStarts(), 0);
  assert.equal(check.mock.callCount(), 0);
  assert.equal(h.getSessionCall(), null);
});

test('routes session subcommands including leading global flags', async () => {
  const harness = createHarness();

  const sessionCode = await harness.service.run(['--port', '8080', 'session', 'list', '--output', 'tsv']);
  assert.equal(sessionCode, 9);
  assert.equal(harness.environment.SERVER_PORT, '8080');
  assert.deepEqual(harness.getSessionCall(), ['list', '--output', 'tsv']);
  assert.equal(await harness.service.run(['--port=9090', 'session', '--help']), 9);
  assert.equal(harness.environment.SERVER_PORT, '9090');
  assert.deepEqual(harness.getSessionCall(), ['--help']);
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

test('public barrel createCliApplication().run supports session subcommands', async () => {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const app = createCliApplication();
    assert.equal(await app.run(['session', '--help']), 0);
    assert.equal(await app.run(['skill', '--help']), 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  const output = chunks.join('');
  assert.match(output, /Usage: cloudcli session <command>/);
  assert.match(output, /cloudcli skill install/);
});

test('cli.ts handles session subcommands with and without leading global flags', () => {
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
  assert.match(runCli(['session', '--help']), /Usage: cloudcli session <command>/);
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
