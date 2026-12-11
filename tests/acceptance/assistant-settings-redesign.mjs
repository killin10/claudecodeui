import assert from 'node:assert/strict';

import { withInspectorFixture } from './with-inspector-fixture.mjs';

await withInspectorFixture('assistant-settings-redesign', async ({ page, origin, out, pageErrors }) => {
  await page.goto(origin + '/assistant/settings');
  const button = name => page.getByRole('button', { name, exact: true });
  const capture = name => page.screenshot({ path: out + '/' + name + '.png', animations: 'disabled' });
  const name = page.getByRole('textbox', { name: '助理名称' });
  await name.waitFor();
  assert.equal(await button('保存设置').count(), 0);
  await name.fill('小禾');
  await page.getByRole('textbox', { name: '全局提示词' }).fill('请直接回答，并说明建议的依据。');
  await page.getByRole('textbox', { name: '个人资料' }).fill('研发工程师，偏好简体中文。');
  await page.getByText('小禾', { exact: true }).waitFor();
  await capture('desktop-identity');

  await button('执行与任务').click();
  await page.getByRole('switch', { name: '暂停后台自动调度' }).click();
  await page.getByRole('switch', { name: '为任务独立配置执行器' }).click();
  const bar = button('保存设置');
  await page.getByRole('switch', { name: '暂停后台自动调度' }).scrollIntoViewIfNeeded();
  const bounds = await bar.boundingBox();
  assert.ok(bounds && bounds.y + bounds.height <= page.viewportSize().height);
  await capture('desktop-execution');

  await button('会话摘要').click();
  await page.getByRole('switch', { name: '启用普通会话摘要' }).check();
  await button('调度与预算参数').click();
  await page.getByText('请先保存摘要设置，再扫描或重试。').waitFor();
  assert.equal(await page.getByRole('term').count(), 4);
  assert.ok(await button('立即扫描').isDisabled());
  await capture('desktop-digest');
  await page.getByRole('spinbutton', { name: '每小时模型调用上限' }).scrollIntoViewIfNeeded();
  await capture('desktop-budget');

  await button('工作目录').click();
  await page.getByText('当前目录', { exact: true }).waitFor();
  assert.equal(await bar.count(), 0);
  await capture('desktop-workspace');
  await button('身份与个性化').click();
  assert.equal(await name.inputValue(), '小禾');
  await button('放弃更改').click();
  assert.equal(await name.inputValue(), '');
  assert.equal(await bar.count(), 0);

  // Save only the scheduling change, then follow the real paused banner back to its switch.
  await button('执行与任务').click();
  const pause = page.getByRole('switch', { name: '暂停后台自动调度' });
  await pause.check();
  await button('保存设置').click();
  await page.getByRole('status').filter({ hasText: '保存成功' }).waitFor();
  await page.locator('header a[href="/assistant/tasks"]').click();
  await page.getByRole('link', { name: '前往设置' }).click();
  assert.equal(await pause.getAttribute('aria-checked'), 'true');
  await pause.uncheck();
  await button('保存设置').click();
  await page.getByRole('status').filter({ hasText: '保存成功' }).waitFor();
  await button('身份与个性化').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await name.fill('小禾');
  const pill = button('身份与个性化');
  assert.ok(await pill.evaluate(el => el.parentElement.scrollWidth > el.parentElement.clientWidth));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await capture('mobile-identity');
  await button('工作目录').click();
  await page.getByText('当前目录', { exact: true }).waitFor();
  await button('会话摘要').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await capture('mobile-digest-dark');
  assert.deepEqual(pageErrors, []);
  console.log('PASS: desktop sections, sticky actions, digest guard, draft discard, 390px pill navigation and dark mode');
});
