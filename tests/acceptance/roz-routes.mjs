import assert from 'node:assert/strict';
import { withInspectorFixture } from './with-inspector-fixture.mjs';

await withInspectorFixture('roz-routes', async ({ page, ctx, origin, meta, pageErrors }) => {
  const errors = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(`${message.location().url}: ${message.text()}`); });
  page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  // Keep optional fonts and GitHub metadata offline; do not intercept Roz requests.
  await ctx.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await ctx.route('https://api.github.com/repos/siteboon/claudecodeui', route => route.fulfill({ json: { stargazers_count: 0 } }));
  await ctx.route('https://api.github.com/repos/*/*/releases/latest', route => route.fulfill({ json: { tag_name: 'v0.0.0' } }));
  const visit = async (path, target = path) => {
    await page.goto(origin + path);
    await page.waitForURL(origin + target);
    await page.locator('main h1').filter({ hasText: /^Roz$/ }).waitFor();
  };
  await visit('/roz');
  await page.getByRole('link', { name: 'Roz', exact: true }).filter({ hasText: 'Roz' }).waitFor();
  const card = page.locator('[id^="roz-event-"]').filter({ hasText: '已找到调度入口' }).first();
  await card.waitFor();
  const anchor = await card.getAttribute('id');
  const composer = page.locator('textarea:visible').last();
  for (const prefix of ['/roz#roz-event-42', '/assistant#assistant-event-42', '/roz/tasks/old', '/assistant/tasks/old']) {
    await composer.fill(`[Old](${prefix}) follow up`);
    await card.getByRole('button', { name: '回复任务' }).click();
    assert.equal(await composer.inputValue(), `[重构调度队列](/roz#${anchor}) follow up`);
  }
  await visit('/roz/tasks');
  await page.getByText('检查明日计划', { exact: true }).first().waitFor();
  await visit('/roz/settings');
  assert.equal(await page.getByRole('textbox', { name: 'Roz 名称' }).inputValue(), '');
  await visit('/assistant', '/roz');
  await visit('/assistant/tasks', '/roz/tasks');
  await visit(`/assistant/tasks/${meta.alpha.task}`, `/roz/tasks/${meta.alpha.task}`);
  await visit('/assistant/settings?section=execution', '/roz/settings?section=execution');
  const hash = '#' + anchor.replace('roz-', 'assistant-');
  await visit('/assistant?source=history' + hash, '/roz?source=history' + hash);
  await card.waitFor();
  assert.deepEqual([...pageErrors, ...errors], []);
  console.log('PASS: Roz pages, default name, event replies and legacy URLs (path, query, hash)');
});
