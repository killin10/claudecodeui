import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withInspectorFixture } from './with-inspector-fixture.mjs';

await withInspectorFixture('roz-inspector', async ({ page, ctx, origin, out, meta, outgoing, pageErrors, child }) => {
  await ctx.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await ctx.route('https://api.github.com/repos/siteboon/claudecodeui', route => route.fulfill({ json: { stargazers_count: 0 } }));
  await ctx.route('https://api.github.com/repos/*/*/releases/latest', route => route.fulfill({ json: { tag_name: 'v0.0.0' } }));
  const errors = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) errors.push(response.status() + ' ' + response.url()); });
  await page.goto(origin + '/roz');
  const header = page.locator('main > header');
  const tab = (name) => header.getByRole('tab', { name, exact: true });
  const drawer = page.getByRole('complementary', { name: 'Roz 任务' });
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
  const group = page.getByRole('dialog', { name: /进行中/ });
  const activeChip = header.getByRole('button', { name: /进行中/ });
  const row = name => group.getByRole('listitem').filter({ hasText: name });
  const inspect = async name => {
    await activeChip.click();
    await row(name).getByRole('button', { name: '右侧查看' }).click();
    await group.waitFor({ state: 'detached' });
    assert.equal(page.url(), origin + '/roz');
  };
  const checkNarrow = async () => {
    await activeChip.click();
    assert.equal(await group.getByRole('button').count(), 0);
    assert.equal(await row('重构调度队列').getByRole('link', { name: '查看会话' }).getAttribute('href'), '/session/' + meta.alpha.sid);
    await page.keyboard.press('Escape');
  };
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, theme === 'dark');
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await activeChip.waitFor();
      assert.equal(await page.getByRole('region', { name: '进行中' }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await activeChip.click();
      const bounds = await group.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      assert.equal(await group.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      assert.equal(await group.getByRole('link', { name: '任务详情' }).count(), 2);
      await page.screenshot({ path: out + '/menu-' + width + '-' + theme + '.png' });
      if (width === 390) {
        assert.equal(await group.getByRole('button').count(), 0);
        assert.equal(await group.getByRole('link', { name: '查看会话' }).count(), 2);
        await page.keyboard.press('Escape');
        continue;
      }
      assert.equal(await group.getByRole('button', { name: '右侧查看' }).count(), 2);
      await row('重构调度队列').getByRole('button', { name: '右侧查看' }).press('Enter');
      await group.waitFor({ state: 'detached' });
      await exact(drawer, '历史输出 alpha').waitFor();
      const left = await page.locator('.chat-messages-pane:visible').first().boundingBox();
      const right = await drawer.boundingBox();
      assert.ok(left.width > 0 && left.x + left.width <= right.x && right.x + right.width <= width);
      await page.screenshot({ path: out + '/split-' + theme + '.png' });
      await activeChip.click();
      const close = row('重构调度队列').getByRole('button', { name: '关闭右侧' });
      assert.equal(await close.getAttribute('aria-pressed'), 'true');
      await close.press('Space');
      await drawer.waitFor({ state: 'detached' });
      await group.waitFor({ state: 'detached' });
      assert.ok(await activeChip.evaluate(el => document.activeElement === el));
      assert.equal(page.url(), origin + '/roz');
    }
    console.log('PASS:', theme, 'desktop split, keyboard toggle and mobile menu');
  }
  await activeChip.click();
  await group.getByText('重构调度队列', { exact: true }).waitFor();
  assert.equal(await group.locator('li').count(), 2);
  await group.getByRole('img', { name: 'Pi' }).first().waitFor();
  assert.equal(page.url(), origin + '/roz');
  await page.screenshot({ path: out + '/task-popover.png' });
  await page.keyboard.press('Escape');
  await group.waitFor({ state: 'detached' });
  assert.ok(!outgoing.some(frame => frame.includes('chat.abort')));
  await activeChip.click();
  await activeChip.click();
  await group.waitFor({ state: 'detached' });
  await activeChip.click();
  assert.equal(await row('重构调度队列').getByRole('link', { name: '任务详情' }).getAttribute('href'), '/roz/tasks/' + meta.alpha.task);
  await header.getByRole('heading').click();
  await group.waitFor({ state: 'detached' });
  await header.getByRole('button', { name: /待确认/ }).click();
  await page.getByRole('dialog', { name: /待确认/ }).getByRole('link', { name: '前往主对话回复' }).click();
  await page.getByRole('dialog', { name: /待确认/ }).waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.value?.includes('确认工作范围'));
  assert.equal(page.url(), origin + '/roz');
  await page.locator('textarea:visible').last().fill('');
  await inspect('重构调度队列');
  await exact(drawer, '历史输出 alpha').waitFor();
  assert.equal(page.url(), origin + '/roz');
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
    const row = el.querySelector('[data-message-timestamp]');
    return { stamp: row.dataset.messageTimestamp, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop };
  });
  // The transcript only loads older messages in response to user scrolling.
  await right.hover();
  await page.mouse.wheel(0, -10000);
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
  for (const name of ['文件', 'Git', 'TUI', '聊天']) {
    await tab(name).click();
    assert.equal(await tab(name).getAttribute('aria-selected'), 'true');
  }
  assert.equal(await page.getByRole('region', { name: '进行中' }).count(), 0);
  await tab('文件').click();
  await page.getByText('sample.ts', { exact: true }).first().click();
  const editor = page.locator('.cm-content:visible').first();
  await editor.waitFor();
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' // local-unsaved');
  await inspect('重构调度队列');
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
  await inspect('核对发布清单');
  await exact(drawer, '历史输出 beta').waitFor();
  await inspect('重构调度队列');
  await exact(drawer, '历史输出 alpha').waitFor();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  assert.ok((await editor.innerText()).includes('local-unsaved'));
  await inspect('重构调度队列');
  const input = page.locator('textarea:visible').last();
  await input.fill('保留我的草稿');
  await exact(drawer, '历史输出 alpha').waitFor();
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
      document.activeElement.value.includes('/roz#roz-event-'),
  );
  assert.ok((await input.inputValue()).endsWith('保留我的草稿'));
  assert.equal(page.url(), origin + '/roz');
  const sep = drawer.getByRole('separator', { name: '调整右侧面板宽度' });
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
  await header.getByRole('button', { name: '1 进行中' }).click();
  assert.equal(await row('核对发布清单').count(), 0);
  await page.keyboard.press('Escape');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(await drawer.count(), 0);
  await page.getByRole('button', { name: '右侧查看', exact: true }).first().click();
  await drawer.getByRole('combobox').waitFor();
  assert.equal((await drawer.boundingBox()).width, resized);
  await page.getByRole('button', { name: '正在右侧查看', exact: true }).waitFor();
  const sid = await drawer.getByRole('combobox').inputValue();
  // Leaving Roz now discards the test edit that survived the earlier switch.
  const discard = page.waitForEvent('dialog').then(async dialog => {
    assert.equal(dialog.type(), 'confirm');
    await dialog.accept();
  });
  await drawer.getByRole('link', { name: '全页打开' }).click();
  await discard;
  await page.waitForURL('**/session/' + sid);
  await page.getByText('正在查看后台任务执行过程（只读）').waitFor();
  const fullHeader = page.locator('header').filter({ has: page.getByRole('tablist') });
  assert.equal(await fullHeader.count(), 1);
  await oneRow(fullHeader, [fullHeader.getByRole('link', { name: '任务详情' }), fullHeader.getByRole('img', { name: 'Pi' }), fullHeader.getByRole('heading'), fullHeader.getByText('Run #1'), fullHeader.getByRole('tablist')]);
  await page.screenshot({ path: out + '/task-full-page.png' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + '/roz');
  await exact(drawer, '任务滚动测试 27').waitFor();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await inspect('重构调度队列');
  // After replay the old history tail can be an unmounted lazy row.
  await exact(drawer, '任务滚动测试 27').waitFor();
  await page.setViewportSize({ width: 1279, height: 800 });
  await drawer.waitFor({ state: 'detached' });
  await checkNarrow();
  await page.setViewportSize({ width: 390, height: 844 });
  await exact(page, '历史输出 main').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ animations: 'disabled', path: out + '/mobile.png' });
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(origin + '/roz');
  await exact(page, '历史输出 main').waitFor();
  assert.equal(await drawer.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ animations: 'disabled', path: out + '/narrow.png' });
  await activeChip.click();
  assert.equal(page.url(), origin + '/roz');
  await group.locator('li').filter({ hasText: '重构调度队列' }).getByRole('link', { name: '查看会话' }).click();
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
  assert.deepEqual(errors, []);
  console.log(
    'PASS: native history, private live streams, switch, stop, quote, width, headers, full-page and narrow fallback',
  );
});
