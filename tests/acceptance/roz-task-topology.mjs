import assert from 'node:assert/strict';
import { withInspectorFixture } from './with-inspector-fixture.mjs';

await withInspectorFixture('roz-task-topology', async ({ page, ctx, origin, meta, pageErrors, out }) => {
  const errors = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) errors.push(response.status() + ' ' + response.url()); });
  await ctx.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await ctx.route('https://api.github.com/repos/siteboon/claudecodeui', route => route.fulfill({ json: { stargazers_count: 0 } }));
  await ctx.route('https://api.github.com/repos/*/*/releases/latest', route => route.fulfill({ json: { tag_name: 'v0.0.0' } }));

  // Only replace the list snapshot. The first card still opens a real isolated task detail.
  const first = meta.alpha.task;
  const base = {
    provider: 'pi', model: 'openai/gpt-6.3-astra', cwd: '/work/example', updated: Date.now() - 90000,
    revision: 1, status: 'running', requirement: '', criteria: '', summary: '', approval: 0,
  };
  const rows = [
    { id: first, title: '重构调度队列', summary: '已完成改动，正在检查变更。', latestSessionId: meta.alpha.sid,
      latestReviewSessionId: meta.beta.sid, activeSessionRole: 'reviewer', reviewPolicy: { enabled: true, round: 1, maxRounds: 2 } },
    { id: 'second', title: '补齐执行信息', summary: '正在检查历史任务。' },
    { id: 'merge', title: '合入调度队列', status: 'queued', dependsOn: [first] },
    { id: 'finish', title: '核对发布清单', status: 'queued', dependsOn: ['second', 'merge'] },
    { id: 'free', title: '整理本周工作摘要', summary: '已整理本周的进展。' },
    { id: 'done', title: '核对历史记录', status: 'completed', summary: '**已核对全部记录。**' },
  ].map(row => ({ ...base, ...row }));
  await ctx.route(url => url.origin === origin && url.pathname === '/api/roz/task-list', route => {
    const params = new URL(route.request().url()).searchParams;
    const term = params.get('query');
    const matches = rows.filter(row => !term || row.title.includes(term));
    const closed = matches.filter(row => row.status === 'completed');
    const active = matches.filter(row => row.status !== 'completed');
    const items = params.get('scope') === 'closed' ? closed : term ? matches : active;
    return route.fulfill({ json: {
      items, nextOffset: null, total: items.length, closedCount: closed.length, now: Date.now(),
      counts: { all: matches.length, active: active.length, attention: 0, scheduled: 0, closed: closed.length },
    } });
  });

  const active = page.locator('[data-group=active]');
  const dialog = page.getByRole('dialog');
  const preview = page.locator('.roz-preview:visible');
  const shot = name => page.screenshot({ path: out + '/' + name + '.png' });
  async function openGraph() {
    await active.getByText('放大', { exact: true }).click();
    await dialog.waitFor();
    // Geometry assertions need the final transform, not an intermediate opening frame.
    await dialog.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
  }
  async function checkPreview() {
    await preview.waitFor();
    const bounds = await preview.boundingBox();
    const viewport = page.viewportSize();
    const owner = await page.locator('.roz-node[data-source]').boundingBox();
    const gap = Math.max(bounds.x - owner.x - owner.width, owner.x - bounds.x - bounds.width,
      bounds.y - owner.y - owner.height, owner.y - bounds.y - bounds.height);
    assert.ok(Math.abs(gap - 8) < 2, 'preview stays next to the transformed node');
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
    assert.match(await preview.innerText(), /\/work\/example/);
    await preview.hover();
    await page.waitForTimeout(250);
    assert.equal(await preview.count(), 1);
  }
  async function checkList() {
    await active.locator('.roz-row').first().waitFor();
    assert.equal(await active.locator('.roz-row').count(), 5);
    await active.locator('.roz-row').first().hover();
    assert.equal(await active.locator('[data-depth], [data-related], .roz-parents, .roz-rail, .roz-board, .roz-preview').count(), 0);
    await page.locator('[data-group=closed] h2 button').click();
    const history = page.locator('[data-group=closed] article');
    await history.getByText('已核对全部记录。').waitFor();
    assert.equal(await history.getByTitle(base.cwd).textContent(), 'example');
    assert.equal(await history.getByTitle(base.model).textContent(), 'Pi · gpt-6.3-astra');
    assert.equal(await history.locator('time').count(), 1);
    assert.equal(await history.getByRole('button').count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }

  for (const mobile of [false, true]) {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(origin + '/roz/tasks');
      await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, theme === 'dark');
      await active.getByText('整理本周工作摘要').waitFor();
      if (!mobile) {
        const node = active.locator('.roz-node').first();
        await node.waitFor();
        assert.equal(await active.locator('.roz-node').count(), 4);
        assert.equal(await active.locator('.roz-edge').count(), 3);
        assert.equal(await active.locator('.roz-board h3, .roz-board text').count(), 0);
        assert.doesNotMatch(await active.innerText(), /阶段|待合入|排队合入/);
        await shot('graph-' + theme);
        await node.hover();
        await checkPreview();
        assert.equal(await active.locator('.roz-edge[data-hot]').count(), 1);
        assert.equal(await active.locator('.roz-node[data-related]').count(), 1);
        assert.equal(await preview.locator('a').count(), 3);
        await shot('hover-' + theme);
        await page.mouse.move(10, 10);
        await preview.waitFor({ state: 'hidden' });
        await node.locator('.roz-hit').focus();
        await page.keyboard.press('Tab');
        assert.ok(await preview.evaluate(el => el.contains(document.activeElement)));
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        await openGraph();
        const canvas = dialog.locator('.roz-canvas');
        const board = canvas.locator('.roz-board');
        const reset = dialog.getByLabel('复位到 100% 并居中');
        await reset.click();
        const centered = await board.boundingBox();
        await dialog.getByLabel('放大', { exact: true }).click();
        assert.equal(await reset.innerText(), '120%');
        await dialog.getByLabel('缩小', { exact: true }).click();
        assert.equal(await reset.innerText(), '100%');
        await canvas.hover({ position: { x: 75, y: 70 } });
        await page.mouse.wheel(0, -80);
        await page.waitForFunction(() => document.querySelector('.roz-zoom [title]').innerText !== '100%');
        const before = await board.boundingBox();
        await page.mouse.down();
        const frame = await canvas.boundingBox();
        await page.mouse.move(frame.x + 125, frame.y + 120, { steps: 5 });
        await page.mouse.up();
        const after = await board.boundingBox();
        assert.ok(Math.abs(after.x - before.x - 50) < 3 && Math.abs(after.y - before.y - 50) < 3);
        await dialog.locator('.roz-node').first().hover();
        await checkPreview();
        await shot('modal-' + theme);
        await reset.click();
        assert.deepEqual(await board.boundingBox(), centered);
        await dialog.getByText('适配屏幕').click();
        const fitted = await board.boundingBox();
        assert.ok(fitted.width <= frame.width && fitted.height <= frame.height && fitted.width > centered.width);
        const menu = dialog.locator('.roz-more button').first();
        await menu.click();
        await page.getByRole('menu').waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        assert.equal(await dialog.count(), 1);
        await menu.click();
        await page.getByRole('menuitem', { name: '停止任务' }).click();
        await page.getByRole('dialog', { name: '停止任务' }).waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('dialog', { name: '停止任务' }).waitFor({ state: 'hidden' });
        assert.equal(await dialog.count(), 1);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await active.getByText('列表', { exact: true }).click();
      } else assert.equal(await active.locator('.roz-views').count(), 0);
      await checkList();
      await shot((mobile ? 'mobile-' : 'list-') + theme);
      await page.getByRole('searchbox').fill('工作摘要');
      await page.getByRole('button', { name: /全部.*1$/ }).waitFor();
      assert.equal(await active.locator('.roz-views').count(), 0);
      assert.equal(await active.locator('.roz-row').count(), 1);
      console.log('PASS', mobile ? 'mobile' : 'desktop', theme);
    }
  }

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(origin + '/roz/tasks?view=active');
  await openGraph();
  await dialog.locator('.roz-zoom > button').last().click();
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 800, height: 720 });
  await active.locator('.roz-row').nth(4).waitFor();
  assert.equal(await active.locator('.roz-views').count(), 0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGraph();
  await dialog.locator('.roz-node').last().hover();
  await checkPreview();
  await page.mouse.move(10, 10);
  await preview.waitFor({ state: 'hidden' });
  await dialog.getByLabel('放大', { exact: true }).click();
  await dialog.locator('.roz-node .roz-hit').first().click();
  await page.waitForURL(origin + '/roz/tasks/' + first);
  await page.getByRole('heading', { name: '重构调度队列' }).waitFor();
  assert.deepEqual([...errors, ...pageErrors], []);
  console.log('PASS: modal navigation, no HTTP errors, console errors or page exceptions');
});
