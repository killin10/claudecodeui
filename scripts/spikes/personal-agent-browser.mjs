import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { phase, base, token, instruction, taskId, execution, eventId } = JSON.parse(readFileSync(0, 'utf8'));
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH,
});
try {
  async function device(width) {
    const context = await browser.newContext({ viewport: { width, height: 850 }, serviceWorkers: 'block' });
    await context.addInitScript((token) => localStorage.setItem('auth-token', token), token);
    const page = await context.newPage();
    await page.goto(base + '/assistant' + (taskId ? '/tasks/' + taskId : ''));
    return page;
  }
  const desktop = await device(1280);
  if (phase === 'reminder') {
    const event = desktop.locator('#assistant-event-' + eventId);
    await event.getByText(instruction, { exact: true }).waitFor();
    assert.equal(await event.count(), 1);
    assert.equal(desktop.url(), base + '/assistant');
    console.log('PASS opening the main conversation after delivery displays the exact reminder');
  } else if (phase === 'configure') {
    if (taskId) {
      await desktop.getByText('更多操作', { exact: true }).click();
    } else {
      await desktop.getByRole('link', { name: '设置', exact: true }).click();
    }
    const provider = desktop.getByRole('combobox', { name: '执行器', exact: true });
    const model = desktop.getByRole('combobox', { name: '模型', exact: true });
    const effort = desktop.getByRole('combobox', { name: '推理强度（effort）', exact: true });
    await provider.selectOption(execution.provider);
    await model.selectOption(execution.model);
    if (execution.effort) await effort.selectOption(execution.effort);
    await desktop.getByRole('combobox', { name: '权限模式', exact: true }).selectOption(execution.permissionMode);
    const saved = desktop.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(taskId ? '/commands' : '/settings'));
    await desktop.getByRole('button', { name: taskId ? '保存任务执行设置' : '保存设置' }).click();
    assert.equal((await saved).status(), 200);
    if (!taskId) {
      await desktop.getByRole('link', { name: '对话', exact: true }).click();
      const link = desktop.getByTitle('更改助理默认执行设置');
      await link.waitFor();
      assert.ok((await link.innerText()).includes(execution.model));
      if (execution.effort) assert.ok((await link.innerText()).includes(execution.effort));
    }
  } else if (phase === 'create' || phase === 'conversation') {
    const sessionUrl = base + '/assistant';
    const tabs = desktop.getByRole('navigation', { name: '我的助理' });
    await tabs.getByRole('link', { name: '对话', current: 'page' }).waitFor();
    const input = desktop.locator('[data-slot="prompt-input"] [data-slot="prompt-input-textarea"]');
    await input.waitFor();
    assert.equal(desktop.url(), sessionUrl);
    await input.fill(instruction);
    await input.press('Control+Enter');
    await desktop.locator('.chat-messages-pane .chat-message.user').getByText(instruction, { exact: true }).waitFor();
    if (phase === 'conversation') {
      const answer = (page) => page.locator('.chat-messages-pane .chat-message.assistant').getByText(/\b42\b/).last();
      const draft = '尚未发送的补充说明';
      await input.fill(draft);
      await tabs.getByRole('link', { name: '任务', exact: true }).click();
      await tabs.getByRole('link', { name: '任务', current: 'page' }).waitFor();
      await tabs.getByRole('link', { name: '设置', exact: true }).click();
      await desktop.getByText('全局提示词', {exact: true}).waitFor();
      await tabs.getByRole('link', { name: '对话', exact: true }).click();
      await input.waitFor();
      assert.equal(desktop.url(), sessionUrl);
      assert.equal(await input.inputValue(), draft);
      await answer(desktop).waitFor({ timeout: 120000 });
      await desktop.waitForFunction(async (token) => {
        const res = await fetch('/api/personal-agent/conversation', { headers: { Authorization: 'Bearer ' + token } });
        return res.ok && !(await res.json()).pending;
      }, token, {timeout: 120000});
      await desktop.reload();
      await answer(desktop).waitFor();
      await desktop.locator('.chat-message.user').getByText(instruction, { exact: true }).waitFor();
      const mobile = await device(390);
      await answer(mobile).waitFor();
      assert.equal(mobile.url(), sessionUrl);
      await mobile.getByRole('navigation', {name: '我的助理'}).getByRole('link', {name: '对话', current: 'page'}).waitFor();
      assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      console.log('PASS native conversation stayed under /assistant across task and settings tabs, retained the draft, and restored history on reload and mobile');
    }
  } else {
    const mobile = await device(390);
    const pages = [desktop, mobile];
    for (const page of pages) {
      await page.getByRole('navigation', {name: '我的助理'}).getByRole('link', {name: '任务', current: 'page'}).waitFor();
      const artifact = page.locator('details[id^="artifact-"]').first();
      if (!(await artifact.evaluate(el => el.open))) await artifact.locator('summary').click();
      await page.locator('article').first().waitFor();
      assert.match(await page.locator('article').first().innerText(), /KITE-47/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByRole('link', {name: /在对话中(?:查看|回复)/}).click();
      await page.waitForURL('**/assistant#assistant-event-*');
      const notification = page.locator(new URL(page.url()).hash);
      await notification.waitFor();
      assert.match(await notification.innerText(), /KITE|确认|初稿/);
    }
    await desktop.locator(new URL(desktop.url()).hash).getByRole('button', { name: '回复任务', exact: true }).click();
    const input = desktop.locator('[data-slot="prompt-input-textarea"]');
    const quote = await input.inputValue();
    assert.ok(quote.includes('#assistant-event-'));
    await input.fill(quote + '先修改初稿，加上库位 RIVER-19。改完继续等我确认。');
    await input.press('Control+Enter');
    console.log('PASS task detail opens the exact main-conversation message on desktop and phone; revision sent through the native composer');
  }
} finally {
  await browser.close();
}
