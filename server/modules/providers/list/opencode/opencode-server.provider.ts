import crypto from 'node:crypto';
import net from 'node:net';

import spawn from 'cross-spawn';
import { OpenCode } from '@opencode/client';

import { reviewSandboxArgs } from '@/shared/utils.js';

import { recordDarwinHost } from './opencode-process.provider.js';

const START_TIMEOUT_MS = 60_000;
const SHARED_HOST_IDLE_MS = 30 * 60_000;

function sharedIdleMs() {
  const value = Number(process.env.CLOUDCLI_OPENCODE_SHARED_IDLE_MS?.trim() || NaN);
  if (Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff) return value;
  // The child and its pipes (unlike the idle timer) keep Node test workers alive.
  return process.env.NODE_TEST_CONTEXT ? 200 : SHARED_HOST_IDLE_MS;
}

const children = new Set<{ close(): void; closed: Promise<void> }>();

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free port for OpenCode.'));
      });
    });
  });
}

function spawnTurnServer(port: number, signal: AbortSignal | undefined, cwd?: string, config?: string, reviewDirectory?: string) {
  const instance = process.platform === 'darwin' ? crypto.randomBytes(16).toString('hex') : undefined;
  const password = crypto.randomBytes(24).toString('base64url');
  const url = `http://127.0.0.1:${port}`;
  const sandbox = reviewDirectory && process.platform === 'darwin'
    ? [...reviewSandboxArgs(reviewDirectory), '/usr/bin/env', 'opencode'] : [];
  const child = spawn(sandbox.length ? '/usr/bin/sandbox-exec' : 'opencode', [...sandbox, 'serve', '--hostname=127.0.0.1', `--port=${port}`], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(config ? { OPENCODE_CONFIG_CONTENT: config } : {}),
      OPENCODE_PASSWORD: password,
      OPENCODE_SERVER_PASSWORD: password,
      ...(instance ? { CLOUDCLI_OPENCODE_INSTANCE: instance } : {}),
      CLOUDCLI_OPENCODE_OWNER_PID: String(process.pid),
    },
  });
  if (instance && child.pid) {
    try {
      child.once('exit', recordDarwinHost(child.pid, port, instance));
    } catch (error) {
      console.warn('[OpenCode] Could not record managed host:', error);
    }
  }
  let failure: Error | undefined;
  let output = '';
  const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  child.on('error', (error) => { failure = error; });
  child.on('exit', (code) => {
    failure = new Error(`OpenCode server exited (${code}): ${output.replaceAll(password, '[redacted]')}`);
  });
  let stopping = false;
  const close = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    child.kill();
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 5000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  };
  if (signal) {
    signal.addEventListener('abort', close, { once: true });
    child.once('exit', () => signal.removeEventListener('abort', close));
  }
  const client = OpenCode.make({
    baseUrl: url,
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
  });
  const closed = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('close', () => resolve());
  });
  const server = { url, close, closed };
  children.add(server);
  void closed.then(() => children.delete(server));
  return { server, client, failure: () => failure, output: () => output };
}

async function awaitReady(running: ReturnType<typeof spawnTurnServer>, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const failure = running.failure();
    if (failure) throw failure;
    // Probe the API, not the CLI's human-facing startup banner.
    const info = await running.client.server.info({ signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]) })
      .catch(() => null);
    if (info) {
      const version = /^(\d+)\.(\d+)\.(\d+)/.exec(info.version);
      const [major, minor, patch] = version?.slice(1).map(Number) ?? [];
      if (major !== 2 || minor < 1 || (minor === 1 && patch < 4)) {
        throw new Error(`CloudCLI requires OpenCode V2 (2.1.4 or newer); installed version is ${info.version}. Run opencode upgrade.`);
      }
      return;
    }
    if (/opencode server listening/i.test(running.output())) {
      throw new Error('CloudCLI requires OpenCode V2. This CLI uses the V1 protocol; run opencode upgrade.');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('OpenCode V2 server did not become ready within 60000ms. Check opencode serve and its logs.');
}

/** Used by the OpenCode runtime and custom-config/cwd operations to own an isolated authenticated V2 server. */
export async function startOpenCodeServer(signal: AbortSignal, cwd?: string, config?: string, reviewDirectory?: string) {
  signal.throwIfAborted();
  const port = await reservePort();
  signal.throwIfAborted();
  const running = spawnTurnServer(port, signal, cwd, config, reviewDirectory);
  try {
    await awaitReady(running, signal);
    return { server: running.server, client: running.client };
  } catch (error) {
    running.server.close();
    throw error;
  }
}

type SharedHostEntry = {
  key: string;
  startController: AbortController;
  starting: Promise<{ server: ReturnType<typeof spawnTurnServer>['server']; client: ReturnType<typeof spawnTurnServer>['client'] }>;
  server?: ReturnType<typeof spawnTurnServer>['server'];
  refs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  disposeWhenIdle: boolean;
  closed: boolean;
};

const sharedHosts = new Map<string, SharedHostEntry>();
let backgroundHostController: AbortController | undefined;
let backgroundHostLease: { close: () => void; closed: Promise<void> } | undefined;
let backgroundHostLastNeeded = 0;
let backgroundHostRetryAt = 0;

function sharedHostKey(): string {
  return Object.entries(process.env)
    .filter(([key]) =>
      key === 'PATH' || key === 'HOME' || key === 'USERPROFILE'
      || key.startsWith('XDG_')
      || key.startsWith('OPENCODE_')
      // Allow test suites switching fake opencode scenarios in-process to isolate host pools.
      || (process.env.FAKE_OPENCODE_SCENARIO !== undefined && key.startsWith('FAKE_OPENCODE_')),
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value ?? ''}`)
    .join('\0');
}

function disposeSharedHost(entry: SharedHostEntry) {
  if (entry.closed) return;
  entry.closed = true;
  entry.startController.abort();
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  if (sharedHosts.get(entry.key) === entry) {
    sharedHosts.delete(entry.key);
  }
  entry.server?.close();
}

function releaseBackgroundHost(forceDispose = false): void {
  if (forceDispose) {
    for (const entry of sharedHosts.values()) {
      entry.disposeWhenIdle = true;
    }
  }
  backgroundHostController?.abort();
  backgroundHostController = undefined;
  backgroundHostLease?.close();
  backgroundHostLease = undefined;
  if (forceDispose) {
    for (const entry of sharedHosts.values()) {
      if (entry.refs === 0) disposeSharedHost(entry);
    }
  }
}

/** Server shutdown awaits all children, including private hosts that have not finished starting. */
export async function shutdownOpenCodeServers(): Promise<void> {
  releaseBackgroundHost();
  for (const entry of sharedHosts.values()) disposeSharedHost(entry);
  for (const child of children) child.close();
  await Promise.all(Array.from(children, child => child.closed));
}

// Signals are sent synchronously, even when process.exit skips the graceful path.
process.once('exit', () => { void shutdownOpenCodeServers(); });

/**
 * Keeps native OpenCode automations dispatchable after the last foreground host exits
 * by holding a lease on the pooled shared OpenCode host.
 * Used by `roz-directory.service.ts` for Roz's background worker.
 */
export function maintainOpenCodeBackgroundHost(needed: boolean, shutdown = false): void {
  const now = Date.now();
  if (!needed) {
    // A tool receipt can close the last task while its native turn is still unwinding.
    if (shutdown || now - backgroundHostLastNeeded > 60_000) {
      releaseBackgroundHost(shutdown);
    }
    return;
  }
  backgroundHostLastNeeded = now;
  if ((backgroundHostController && !backgroundHostController.signal.aborted) || now < backgroundHostRetryAt) return;
  const controller = new AbortController();
  backgroundHostController = controller;
  void acquireSharedOpenCodeServer(controller.signal)
    .then(({ server }) => {
      if (controller.signal.aborted) {
        server.close();
        return;
      }
      backgroundHostLease = server;
      return server.closed;
    })
    .catch(error => {
      if (!controller.signal.aborted) {
        backgroundHostRetryAt = Date.now() + 3000;
        console.error('[OpenCode] Could not start background host', error);
      }
    })
    .finally(() => {
      if (backgroundHostController === controller) {
        backgroundHostController = undefined;
        backgroundHostLease = undefined;
      }
      if (!controller.signal.aborted) backgroundHostRetryAt = Date.now() + 3000;
    });
}

/**
 * Ref-counted, idle-reaped shared OpenCode V2 host for standard (default-env, no custom config)
 * RPC operations such as ordinary chat turns, model catalog, skill discovery, forks, deletions, side questions,
 * and saved-permission management. Calling `server.close()` releases the caller's lease.
 */
export async function acquireSharedOpenCodeServer(signal: AbortSignal) {
  signal.throwIfAborted();
  const key = sharedHostKey();
  let entry = sharedHosts.get(key);
  if (!entry || entry.closed) {
    const startController = new AbortController();
    const created: SharedHostEntry = {
      key,
      startController,
      refs: 0,
      disposeWhenIdle: false,
      closed: false,
      starting: undefined as unknown as SharedHostEntry['starting'],
    };
    created.starting = (async () => {
      try {
        const port = await reservePort();
        if (created.closed || startController.signal.aborted) {
          throw new Error('Shared OpenCode server was closed before spawning.');
        }
        const running = spawnTurnServer(port, startController.signal);
        created.server = running.server;
        void running.server.closed.then(() => disposeSharedHost(created));
        await awaitReady(running, AbortSignal.any([startController.signal, AbortSignal.timeout(START_TIMEOUT_MS)]));
        return { server: running.server, client: running.client };
      } catch (error) {
        disposeSharedHost(created);
        throw error;
      }
    })();
    // Prevent unhandled rejections if every caller aborts before startup settles.
    created.starting.catch(() => undefined);
    entry = created;
    sharedHosts.set(key, entry);
  }

  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.disposeWhenIdle = false;
  entry.refs += 1;

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && !entry.closed) {
      if (entry.disposeWhenIdle) {
        disposeSharedHost(entry);
        return;
      }
      entry.idleTimer = setTimeout(() => disposeSharedHost(entry), sharedIdleMs());
      entry.idleTimer.unref();
    }
  };

  let onAbort: (() => void) | undefined;
  try {
    const host = await Promise.race([
      entry.starting,
      new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        onAbort = () => {
          release();
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    signal.throwIfAborted();
    if (entry.closed) throw new Error('The shared OpenCode server stopped during startup.');
    return {
      client: host.client,
      server: {
        url: host.server.url,
        close: release,
        // A retained runtime may only accept a new prompt under the same host configuration.
        isCurrent: () => !released && !entry.closed && sharedHostKey() === key,
        closed: host.server.closed,
      },
    };
  } catch (error) {
    release();
    throw error;
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
