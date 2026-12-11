import assert from 'node:assert/strict';
import { withInspectorFixture } from './with-inspector-fixture.mjs';

// Keep the conversation and navigation clients mounted while another tab saves settings.
// This checks WebSocket updates rather than mistaking a fresh page load for live sync.
await withInspectorFixture('assistant-custom-name', async ({ page: settings, ctx, origin, out, meta }) => {
  const open = async (url, mobile = false) => {
    const tab = await ctx.newPage();
    tab.setDefaultTimeout(10000);
    if (mobile) await tab.setViewportSize({ width: 390, height: 844 });
    await tab.goto(origin + url);
    return tab;
  };
  await settings.goto(origin + '/assistant/settings');
  const input = settings.getByRole('textbox', { name: '助理名称' });
  assert.equal(await input.getAttribute('placeholder'), '我的助理');
  const chat = await open('/assistant');
  const rail = await open('/assistant');
  await rail.getByTitle('隐藏侧边栏').click();
  const task = await open('/session/' + meta.alpha.sid);
  const mobile = await open('/session/' + meta.ordinary.sid, true);
  const nativeReply = chat.locator('.chat-message.assistant').filter({ hasText: '历史输出 main' });
  const taskEvent = chat.locator('[id^="assistant-event-"]').filter({ hasText: '已找到调度入口' }).first();
  const chip = mobile.locator('header a[href="/assistant"]:visible');
  const back = task.locator('header a[href="/assistant"]:visible').last();
  const title = (tab, name) => tab.locator('main h1').filter({ hasText: name });
  const capture = (tab, filename) => tab.screenshot({ path: out + '/' + filename + '.png', animations: 'disabled' });
  await nativeReply.getByText('我的助理', { exact: true }).waitFor();
  for (const [value, name, prefix] of [['小维', '小维', 'custom'], ['', '我的助理', 'default']]) {
    await input.fill(value);
    const saved = settings.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/personal-agent/settings');
    await settings.getByRole('button', { name: '保存设置' }).click();
    const response = await saved;
    assert.equal(response.status(), 200, await response.text());
    await title(settings, name).waitFor();
    await capture(settings, prefix + '-settings');
    await title(chat, name).waitFor();
    assert.equal(await title(chat, name).getAttribute('title'), name);
    await chat.getByRole('navigation', { name, exact: true }).waitFor();
    await nativeReply.getByText(name, { exact: true }).waitFor();
    await taskEvent.getByText(name, { exact: true }).waitFor();
    await chat.waitForFunction(n => document.title === n, name);
    const sidebar = chat.getByRole('link', { name, exact: true }).filter({ hasText: name });
    await sidebar.waitFor();
    await capture(chat, prefix + '-chat');
    await rail.locator('a[href="/assistant"][aria-label="' + name + '"][title^="' + name + ' ·"]').waitFor();
    await capture(rail, prefix + '-collapsed');
    await chip.getByText(name, { exact: true }).waitFor();
    assert.equal(await chip.getAttribute('aria-label'), name);
    // The fixture has a waiting task: the tooltip describes status without replacing the name.
    assert.ok((await chip.getAttribute('title')).startsWith(name + ' · '));
    await capture(mobile, prefix + '-mobile');
    await task.locator('header a[href="/assistant"][aria-label="' + name + '"]:visible').waitFor();
    assert.equal(await back.getAttribute('title'), name);
    await capture(task, prefix + '-task');
    await settings.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), value);
    await title(settings, name).waitFor();
  }
  console.log('PASS: rename and reset, independent live clients, native/event signatures, navigation, persistence');
});
