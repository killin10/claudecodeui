import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { withInspectorFixture } from './with-inspector-fixture.mjs';

await withInspectorFixture('roz-task-list', async ({ page, ctx, origin, pageErrors, databasePath }) => {
  // Use the isolated worker's real SQLite and routes, not intercepted task responses.
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    const insert = db.prepare(`INSERT INTO roz_tasks(id,owner,title,status,updated,requirement,criteria,approval,model)
      VALUES(?,1,?,'completed',?,'hidden instructions','fixture',0,'test-model')`);
    db.transaction(() => {
      for (let i = 251; i; i--) insert.run('past-' + i, '旧记录 ' + i, Date.now() - i * 1000);
    })();
  } finally {
    db.close();
  }
  await ctx.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await ctx.route('https://api.github.com/repos/siteboon/claudecodeui', route => route.fulfill({ json: { stargazers_count: 0 } }));
  await ctx.route('https://api.github.com/repos/*/*/releases/latest', route => route.fulfill({ json: { tag_name: 'v0.0.0' } }));
  const errors = [];
  const requests = [];
  const responses = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/roz/tasks') errors.push('legacy list: ' + url);
    if (url.pathname === '/api/roz/task-list') requests.push(url.searchParams);
  });
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
    if (new URL(response.url()).pathname === '/api/roz/task-list') responses.push(response.json().catch(() => null));
  });
  const history = page.locator('[data-group=closed] article');
  const toggle = page.locator('[data-group=closed] h2 button');
  const more = count => page.getByRole('button', { name: '加载更多（已显示 ' + count + ' / 251）' });
  for (const theme of ['light', 'dark']) {
    const start = requests.length;
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(origin + '/roz/tasks');
    await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, theme === 'dark');
    await toggle.waitFor();
    await page.locator('[data-group=scheduled] article').first().waitFor();
    await page.locator('[data-group=active] article').first().waitFor();
    assert.equal(await history.count(), 0);
    assert.ok(requests.slice(start).every(params => !params.has('scope') && !params.has('query')));
    await toggle.click();
    await more(30).click();
    await more(60).waitFor();
    assert.equal(await history.count(), 60);
    const refreshed = page.waitForResponse(res => new URL(res.url()).searchParams.get('limit') === '60');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
    await more(60).waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    const search = page.getByRole('searchbox');
    await search.fill('旧记录 250');
    await history.getByText('旧记录 250', { exact: true }).waitFor();
    assert.equal(await history.count(), 1);
    await search.fill('旧记录');
    await more(30).click();
    await more(60).waitFor();
    await page.getByRole('button', { name: '清空搜索' }).click();
    await toggle.waitFor();
    assert.equal(await history.count(), 0);
    await page.goto(origin + '/roz/tasks?view=' + (theme === 'light' ? 'history' : 'closed'));
    for (let n = 30; n <= 240; n += 30) await more(n).click();
    await history.nth(250).waitFor();
    assert.equal(await history.count(), 251);
    assert.equal(new Set(await history.locator('a.roz-hit').evaluateAll(links => links.map(link => link.href))).size, 251);
    assert.equal(await page.getByText(/加载更多/).count(), 0);
    assert.deepEqual([...errors, ...pageErrors], []);
    console.log('PASS', theme, 'collapsed, focus, search, 251 unique rows, no legacy list or browser errors');
  }
  for (const result of await Promise.all(responses)) {
    assert.ok(result && result.items.every(row => !('requirement' in row) && !('criteria' in row)));
  }
});
