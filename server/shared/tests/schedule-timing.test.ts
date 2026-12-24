import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as shared from '@/shared/index.js';

test('shared schedule timing uses local wall time across zones and a DST change', () => {
  const next = (timezone: string) => shared.nextScheduleTime(
    shared.scheduleTiming({ cron: '0 9 * * *', timezone }), new Date('2026-03-07T15:00:00Z'));
  assert.equal(next('UTC'), '2026-03-08T09:00:00.000Z');
  assert.equal(next('Asia/Shanghai'), '2026-03-08T01:00:00.000Z');
  assert.equal(next('America/New_York'), '2026-03-08T13:00:00.000Z');
  const once = shared.scheduleTiming({ runAt: '2028-02-29T08:00+08:00', timezone: 'UTC' });
  assert.equal(once.runAt, '2028-02-29T00:00:00.000Z');
  assert.equal(shared.nextScheduleTime(once, new Date(once.runAt!)), null);
});

test('shared schedule timing requires one valid offset timestamp or five numeric cron fields', () => {
  const cron = '0 9 * * *';
  for (const input of [{}, { cron, runAt: '2026-01-01T09:00Z' }, { cron, timezone: 'Invalid/Zone' },
    { runAt: '2026-02-29T09:00Z' }, { runAt: '2028-02-29T09:00' },
    { cron: '0 0 9 * * *' }, { cron: '0 9 * * MON' }, { cron: '0 25 * * *' }]) {
    assert.throws(() => shared.scheduleTiming({ timezone: 'UTC', ...input }), { statusCode: 400 });
  }
});
