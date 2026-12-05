import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAntigravityModels } from '@/modules/providers/list/antigravity/antigravity.provider.js';

test('model families advertise only native levels and keep the IDs of saved presets', () => {
  const rows = parseAntigravityModels([
    'neon-high\tNeon (High)', 'carbon-low\tCarbon (Low)', 'neon-low\tNeon (Low)',
    'orchestrator\tOrchestrator (Neon)', 'a-low\tA Low Latency',
  ].join('\n'));
  const byId = new Map(rows.map(row => [row.value, row]));
  assert.deepEqual(byId.get('neon')?.effort?.values, [{ value: 'low' }, { value: 'high' }]);
  assert.deepEqual(byId.get('carbon')?.effort?.values, [{ value: 'low' }]);
  assert.equal(byId.get('neon-low')?.presetFor, 'neon');
  assert.equal(byId.get('neon-low')?.effort?.default, 'low');
  assert.equal(byId.get('orchestrator')?.effort, undefined);
  assert.equal(byId.get('a-low')?.presetFor, undefined);
});
