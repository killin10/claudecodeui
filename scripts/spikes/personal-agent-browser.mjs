import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { phase, base, token, instruction, taskId } = JSON.parse(readFileSync(0, 'utf8'));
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
  if (phase === 'create') {
    await desktop.getByText('引用已授权资料').click();
    await desktop.getByLabel('设备资料.txt').check();
    await desktop.getByRole('textbox', { name: '给助理发消息' }).fill(instruction);
    await desktop.getByRole('button', { name: '发送', exact: true }).click();
    await desktop.getByText(instruction, { exact: true }).waitFor();
  } else {
    const mobile = await device(390);
    const pages = [desktop, mobile];
    for (const page of pages) {
      await page.locator('article').first().waitFor();
      assert.match(await page.locator('article').first().innerText(), /KITE-47/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page
        .getByRole('textbox', { name: '回复任务' })
        .fill('先修改初稿，加上库位 RIVER-19。改完继续等我确认。');
    }
    const sends = pages.map((page) =>
      page.waitForResponse((response) => response.url().endsWith('/replies')),
    );
    await Promise.all(pages.map((page) => page.getByRole('button', { name: '发送', exact: true }).click()));
    const statuses = (await Promise.all(sends)).map((response) => response.status()).sort();
    assert.deepEqual(statuses, [202, 409]);
    const stale = (await sends[0]).status() === 409 ? desktop : mobile;
    assert.match(await stale.getByRole('textbox', { name: '回复任务' }).inputValue(), /RIVER-19/);
    console.log('PASS desktop and phone submitted the same revision; one accepted, one retained draft');
  }
} finally {
  await browser.close();
}
