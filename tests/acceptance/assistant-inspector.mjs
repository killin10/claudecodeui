import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// Run after npm run build, with playwright-core installed or PLAYWRIGHT_MODULE pointing to its entry point.
// Chromium is launched by Playwright, never attached over CDP. No real credentials are inherited.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-inspector-'));
const out = path.resolve('artifacts/assistant-inspector');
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
  await page.goto(origin + '/assistant');
  const header = page.locator('main > header');
  const tab = (name) => header.getByRole('tab', { name, exact: true });
  const strip = page.getByRole('region', { name: '进行中' });
  const pill = (name) => strip.getByRole('button', { name: new RegExp(name) });
  const drawer = page.getByRole('complementary', { name: '助理任务' });
  const exact = (parent, text) => parent.getByText(text, { exact: true });
  await exact(page, '历史输出 main').waitFor();
  assert.equal(
    await page
      .locator('header')
      .filter({ has: page.getByRole('tablist') })
      .count(),
    1,
  );
  assert.equal(await drawer.count(), 0);
  const group = page.getByRole('dialog');
  const activeChip = header.getByRole('button', { name: /进行中/ });
  await activeChip.click();
  await group.getByText('重构调度队列', { exact: true }).waitFor();
  assert.equal(await group.locator('li').count(), 2);
  await group.getByRole('img', { name: 'Pi' }).first().waitFor();
  assert.equal(page.url(), origin + '/assistant');
  await page.screenshot({ path: out + '/task-popover.png' });
  await page.keyboard.press('Escape');
  await group.waitFor({ state: 'detached' });
  assert.ok(!outgoing.some(frame => frame.includes('chat.abort')));
  await activeChip.click();
  await activeChip.click();
  await group.waitFor({ state: 'detached' });
  await header.getByRole('button', { name: /定时中/ }).click();
  await group.getByText('检查明日计划', { exact: true }).waitFor();
  assert.equal(await group.locator('li').count(), 1);
  assert.equal(await group.getByRole('link', { name: '任务详情' }).getAttribute('href'), '/assistant/tasks/' + meta.scheduled.task);
  await header.getByRole('heading').click();
  await group.waitFor({ state: 'detached' });
  await header.getByRole('button', { name: /待确认/ }).click();
  await group.getByRole('link', { name: '在对话中回复' }).click();
  await group.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.value?.includes('确认工作范围'));
  assert.equal(page.url(), origin + '/assistant');
  await page.locator('textarea:visible').last().fill('');
  await activeChip.click();
  await group.locator('li').filter({ hasText: '重构调度队列' }).getByRole('button', { name: '右侧观察' }).click();
  await group.waitFor({ state: 'detached' });
  await exact(drawer, '历史输出 alpha').waitFor();
  assert.equal(page.url(), origin + '/assistant');
  const right = drawer.locator('.chat-messages-pane');
  const leftViewport = page.locator('.chat-messages-pane:visible').first();
  assert.equal(await page.locator('.chat-messages-pane:visible').count(), 2);
  assert.equal(await leftViewport.evaluate(el => !!el.closest('[data-independent-transcript]')), false);
  const layout = pane => pane.evaluate(el => {
    const style = getComputedStyle(el.querySelector('.chat-content-width'));
    return [getComputedStyle(el).paddingTop, style.paddingInlineStart, style.maxWidth];
  });
  assert.deepEqual(await layout(right), await layout(leftViewport));
  const tools = drawer.getByRole('button', { name: /x3/ });
  await tools.waitFor();
  assert.equal(await tools.getAttribute('aria-expanded'), 'false');
  await tools.click();
  assert.equal(await tools.getAttribute('aria-expanded'), 'true');
  await tools.click();
  const gap = pane => pane.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await page.screenshot({ path: out + '/grouped.png' });
  const downloadPromise = page.waitForEvent('download');
  await drawer.getByRole('button', { name: '导出对话' }).click();
  await page.getByText('JSON (.json)', { exact: true }).click();
  const exported = JSON.parse(await readFile(await (await downloadPromise).path(), 'utf8'));
  assert.equal(exported.title, '重构调度队列');
  assert.equal(exported.messageCount, 64);
  assert.ok(exported.messages.some(m => m.content === '历史输入 alpha'));
  assert.ok(!JSON.stringify(exported).includes('历史输出 main'));
  await drawer.getByText(/显示 20 \/ 64/).waitFor({ state: 'attached' });
  const leftBefore = await leftViewport.evaluate(el => el.scrollTop);
  const older = page.waitForResponse(r => r.ok() && r.url().includes(meta.alpha.sid) && new URL(r.url()).searchParams.get('offset') === '20');
  const anchor = await right.evaluate(el => {
    el.scrollTop = 0;
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll('[data-message-timestamp]')].find(row => row.getBoundingClientRect().bottom >= top);
    return { stamp: row.dataset.messageTimestamp, offset: row.getBoundingClientRect().top - top };
  });
  await older;
  await drawer.getByText(/显示 40 \/ 64/).waitFor();
  const position = await right.evaluate((el, stamp) =>
    el.querySelector('[data-message-timestamp="' + stamp + '"]').getBoundingClientRect().top - el.getBoundingClientRect().top, anchor.stamp);
  assert.ok(Math.abs(position - anchor.offset) <= 2, 'anchor moved: ' + [anchor.offset, position]);
  assert.ok(await gap(right) > 100);
  assert.equal(await leftViewport.evaluate(el => el.scrollTop), leftBefore);
  await page.screenshot({ path: out + '/anchored.png' });
  console.log('PREPEND: 20 -> 40 / 64; anchor delta (px):', position - anchor.offset);
  await drawer.getByRole('button', { name: /加载全部消息/ }).click();
  await drawer.getByText(/已加载全部|全部消息已加载/).waitFor();
  await right.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const oneRow = async (bar, controls) => {
    const bounds = await bar.boundingBox();
    assert.ok(bounds.height <= 55, 'single compact header: ' + bounds.height);
    const centers = await Promise.all(controls.map(async item => {
      const rect = await item.boundingBox();
      assert.ok(rect && rect.width > 0 && rect.height > 0);
      return rect.y + rect.height / 2;
    }));
    assert.ok(Math.max(...centers) - Math.min(...centers) <= 4, 'controls share a row: ' + centers);
    const icon = bar.getByRole('img', { name: 'Pi' });
    assert.match(await icon.getAttribute('title'), /fixture\/dev.*sandbox/);
  };
  const drawerBar = drawer.locator('header');
  await oneRow(drawerBar, [drawerBar.getByRole('img'), drawerBar.getByRole('combobox'), drawerBar.getByText('Run #1'), drawerBar.getByRole('button', { name: '停止' }), drawerBar.getByRole('link')]);
  await drawerBar.getByRole('button', { name: '关闭' }).click();
  await exact(page, '历史输出 main').waitFor();
  for (const name of ['文件', 'Git', 'Shell', '聊天']) {
    await tab(name).click();
    assert.equal(await tab(name).getAttribute('aria-selected'), 'true');
  }
  assert.equal((await strip.boundingBox()).height, 40);
  await tab('文件').click();
  await page.getByText('sample.ts', { exact: true }).first().click();
  const editor = page.locator('.cm-content:visible').first();
  await editor.waitFor();
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' // local-unsaved');
  await pill('重构调度队列').click();
  await exact(drawer, '历史输出 alpha').waitFor();
  assert.equal(await page.locator('.cm-content:visible').count(), 0);
  // The observed link belongs to the task cwd. Switching to it must ask
  // about the concealed editor, and declining must leave both buffers intact.
  const dismissed = page.waitForEvent('dialog').then(async dialog => {
    assert.equal(dialog.type(), 'confirm');
    await dialog.dismiss();
  });
  await drawer.getByRole('link', { name: 'sample.ts', exact: true }).click();
  await dismissed;
  assert.equal(await drawer.isVisible(), true);
  await pill('核对发布清单').click();
  await exact(drawer, '历史输出 beta').waitFor();
  await pill('重构调度队列').click();
  await exact(drawer, '历史输出 alpha').waitFor();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  assert.ok((await editor.innerText()).includes('local-unsaved'));
  await pill('重构调度队列').click();
  const input = page.locator('textarea:visible').last();
  await input.fill('保留我的草稿');
  await pill('重构调度队列').click();
  await exact(drawer, '历史输出 alpha').waitFor();
  assert.equal(await pill('重构调度队列').getAttribute('aria-pressed'), 'true');
  assert.equal(await drawer.getByText('历史输出 main').count(), 0);
  // A shortcut in the right pane must not abort the left turn.
  await drawer.getByRole('button', { name: '关闭', exact: true }).focus();
  await page.keyboard.press('Escape');
  assert.ok(!outgoing.some((frame) => frame.includes('chat.abort')));
  const emit = (name, frames) => child.send({ name, frames });
  emit('alpha', [
    { kind: 'thinking', content: '正在核对测试样例' },
    {
      kind: 'tool_use',
      toolId: 'edit-1',
      toolName: 'Edit',
      toolInput: { file_path: 'sample.ts', old_string: 'version = 1', new_string: 'version = 2' },
    },
    { kind: 'tool_result', toolId: 'edit-1', content: '文件已更新' },
    { kind: 'stream_delta', content: '右侧实时' },
  ]);
  emit('main', [{ kind: 'stream_delta', content: '左侧实时' }]);
  emit('alpha', [{ kind: 'stream_delta', content: '：变更通过' }, { kind: 'stream_end' }]);
  emit('main', [{ kind: 'stream_delta', content: '：继续讨论' }, { kind: 'stream_end' }]);
  await exact(drawer, '右侧实时：变更通过').waitFor();
  await exact(page, '左侧实时：继续讨论').waitFor();
  assert.equal(await drawer.getByText('左侧实时：继续讨论').count(), 0);
  assert.equal(await exact(page, '右侧实时：变更通过').count(), 1);
  assert.equal(await input.inputValue(), '保留我的草稿');
  assert.equal(await drawer.locator('textarea').count(), 0);
  await drawer.getByRole('button', { name: '引用到左侧回复' }).click();
  await page.waitForFunction(
    () =>
      document.activeElement?.tagName === 'TEXTAREA' &&
      document.activeElement.value.includes('/assistant#assistant-event-'),
  );
  assert.ok((await input.inputValue()).endsWith('保留我的草稿'));
  assert.equal(page.url(), origin + '/assistant');
  const sep = drawer.getByRole('separator', { name: '调整观察抽屉宽度' });
  const start = (await drawer.boundingBox()).width;
  const b = await sep.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + 40);
  await page.mouse.down();
  await page.mouse.move(b.x - 70, b.y + 40, { steps: 7 });
  await page.mouse.up();
  const resized = (await drawer.boundingBox()).width;
  assert.ok(resized > start + 40);
  // Expand the task's actual tool and reasoning rows rather than taking a screenshot of a collapsed summary.
  await drawer.getByText(/Thought for/).click();
  await exact(drawer, '正在核对测试样例').waitFor();
  await drawer.getByText('sample.ts', { exact: false }).first().click();
  await drawer
    .getByText(/version = 2/)
    .first()
    .waitFor();
  await page.screenshot({ animations: 'disabled', path: out + '/wide.png' });
  await leftViewport.evaluate((el) => (el.scrollTop = 0));
  const leftOffset = await leftViewport.evaluate((el) => el.scrollTop);
  await right.evaluate(el => { el.scrollTop = el.scrollHeight; });
  emit(
    'alpha',
    Array.from({ length: 28 }, (_, i) => ({ kind: 'text', role: 'assistant', content: '任务滚动测试 ' + i })),
  );
  await exact(drawer, '任务滚动测试 27').waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-independent-transcript] .chat-messages-pane');
    return el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
  });
  await page.screenshot({ path: out + '/live-tail.png' });
  assert.equal(await leftViewport.evaluate((el) => el.scrollTop), leftOffset);
  await drawer.getByRole('combobox').selectOption(meta.beta.sid);
  await exact(drawer, '历史输出 beta').waitFor();
  assert.equal(await exact(drawer, '历史输出 alpha').count(), 0);
  emit('alpha', [{ kind: 'text', role: 'assistant', content: '旧任务后续' }]);
  emit('beta', [{ kind: 'text', role: 'assistant', content: '新任务实时记录' }]);
  await exact(drawer, '新任务实时记录').waitFor();
  assert.equal(await exact(page, '旧任务后续').count(), 0);
  const stop = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes(meta.beta.task),
  );
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  assert.ok((await stop).ok());
  await exact(drawer, '已停止').waitFor();
  assert.equal(await strip.getByRole('button', { name: /核对发布清单/ }).count(), 0);
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(await drawer.count(), 0);
  await page.getByRole('button', { name: '右侧观察' }).first().click();
  await drawer.getByRole('combobox').waitFor();
  assert.equal((await drawer.boundingBox()).width, resized);
  await page.getByRole('button', { name: '正在右侧观察' }).waitFor();
  const sid = await drawer.getByRole('combobox').inputValue();
  await drawer.getByRole('link', { name: '全页打开' }).click();
  await page.waitForURL('**/session/' + sid);
  await page.getByText('正在查看后台任务执行过程（只读）').waitFor();
  const fullHeader = page.locator('header').filter({ has: page.getByRole('tablist') });
  assert.equal(await fullHeader.count(), 1);
  await oneRow(fullHeader, [fullHeader.getByRole('link', { name: '任务详情' }), fullHeader.getByRole('img', { name: 'Pi' }), fullHeader.getByRole('heading'), fullHeader.getByText('Run #1'), fullHeader.getByRole('tablist')]);
  await page.screenshot({ path: out + '/task-full-page.png' });
  await page.goto(origin + '/assistant');
  await strip.waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });
  await pill('重构调度队列').click();
  // After replay the old history tail can be an unmounted lazy row.
  await exact(drawer, '任务滚动测试 27').waitFor();
  await page.setViewportSize({ width: 1279, height: 800 });
  await drawer.waitFor({ state: 'detached' });
  assert.equal(await strip.getByRole('link', { name: /重构调度队列/ }).count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await exact(page, '历史输出 main').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ animations: 'disabled', path: out + '/mobile.png' });
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(origin + '/assistant');
  await exact(page, '历史输出 main').waitFor();
  assert.equal(await strip.getByRole('button').count(), 0);
  assert.equal(await drawer.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ animations: 'disabled', path: out + '/narrow.png' });
  assert.equal(await strip.getByRole('link', { name: /重构调度队列/ }).getAttribute('href'), '/session/' + meta.alpha.sid);
  await activeChip.click();
  assert.equal(page.url(), origin + '/assistant');
  await group.locator('li').filter({ hasText: '重构调度队列' }).getByRole('link', { name: '查看执行会话' }).click();
  await page.waitForURL('**/session/' + meta.alpha.sid);
  await fullHeader.getByRole('heading', { name: '重构调度队列' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await oneRow(fullHeader, [fullHeader.getByRole('img', { name: 'Pi' }), fullHeader.getByRole('heading'), fullHeader.getByRole('tablist')]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: out + '/task-full-mobile.png' });
  const mobileFileTab = fullHeader.getByRole('tab', { name: '文件' });
  await mobileFileTab.click();
  assert.equal(await mobileFileTab.getAttribute('aria-selected'), 'true');
  await fullHeader.getByRole('tab', { name: '聊天', exact: true }).click();
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(origin + '/session/' + meta.ordinary.sid);
  await exact(page, '历史输出 ordinary').waitFor();
  await page.locator('header [role=tablist]').waitFor();
  await page.locator('textarea:visible').last().waitFor();
  assert.equal(await drawer.count(), 0);
  await page.screenshot({ animations: 'disabled', path: out + '/ordinary.png' });
  assert.deepEqual(pageErrors, []);
  console.log(
    'PASS: native history, private live streams, switch, stop, quote, width, headers, full-page and narrow fallback',
  );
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
