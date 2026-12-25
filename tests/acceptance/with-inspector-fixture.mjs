import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// Run after npm run build, with playwright-core installed or PLAYWRIGHT_MODULE pointing to its entry point.
// Chromium is launched by Playwright, never attached over CDP. No real credentials are inherited.
export async function withInspectorFixture(scenario, exercise) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-inspector-'));
  const out = path.resolve('artifacts', scenario);
  await mkdir(out, { recursive: true });
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((r) => listener.close(r));
  const origin = 'http://127.0.0.1:' + port;
  const env = {
    PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
    HOME: dir,
    USER: 'fixture',
    SHELL: '/bin/sh',
    DATABASE_PATH: dir + '/db.sqlite',
    HOST: '127.0.0.1',
    SERVER_PORT: String(port),
    TMPDIR: dir,
  };
  const child = fork(new URL('./inspector-fixture.mjs', import.meta.url), [], {
    env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  let ctx, page;
  try {
    const [{ meta, token }] = await Promise.race([
      once(child, 'message'),
      exited.then(() => {
        throw Error('server exited before seeding');
      }),
    ]);
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(origin)
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await new Promise((r) => setTimeout(r, 100));
    }
    ctx = await chromium.launchPersistentContext(dir + '/browser', {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      env,
      reducedMotion: 'reduce',
      headless: true,
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
    });
    await ctx.route('**/*', (route) => {
      const u = new URL(route.request().url());
      return u.origin === origin || !/^https?:/.test(u.protocol) ? route.continue() : route.abort();
    });
    // Optional external CLI discovery isn't part of this scenario and must not launch installers.
    await ctx.route('**/api/taskmaster/installation-status', (route) =>
      route.fulfill({
        json: {
          success: true,
          installation: { isInstalled: false },
          mcpServer: { hasMCPServer: false },
          isReady: false,
        },
      }),
    );
    await ctx.addInitScript((token) => localStorage.setItem('auth-token', token), token);
    page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    const outgoing = [];
    page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => outgoing.push(String(payload))));
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().startsWith(origin))
        console.log('HTTP', r.status(), new URL(r.url()).pathname);
    });
    await exercise({ page, ctx, origin, out, meta, outgoing, pageErrors, child, databasePath: env.DATABASE_PATH });
  } catch (err) {
    if (page) {
      await writeFile(out + '/failure.txt', (await page.locator('body').innerText()).slice(-10000));
      await page.screenshot({ path: out + '/failure.png' });
    }
    throw err;
  } finally {
    await ctx?.close();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
