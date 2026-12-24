import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionControlService } from '@/modules/session-control/index.js';

import { DEFAULT_ROZ_DIGEST } from '../../../../shared/roz.js';
import { validateAuxiliary, validateDigestSettings } from '../roz-digest-settings.js';

test('legacy settings stay off and opt-in requires a stateless adapter, valid model and bounded schedule', async (t) => {
  const probe = t.mock.method(
    sessionControlService,
    'validateModel',
    async (_provider: string, _cwd: unknown, model?: string) => {
      if (model !== 'fixture/model') throw new Error('Unknown model');
      return model;
    },
  );
  assert.deepEqual(validateDigestSettings(undefined), DEFAULT_ROZ_DIGEST);
  assert.deepEqual(validateDigestSettings({excludedProjects:['/a/b/','/a/c/../b']}).excludedProjects,['/a/b']);
  for (const edit of [
    { excludedProjects: ['relative'] }, { excludedProjects: ['/a\0'] }, { excludedProjects: Array(257).fill('/a') },
    { excludeScheduledSessions: 1 }, { idleMinutes: 4 },
    { backfillDays: 0 },
    { maxPerHour: 121 },
    { includeTaskSessions: 1 },
    { enabled: true, provider: 'opencode' },
  ]) {
    assert.throws(() => validateDigestSettings(edit));
  }
  for (const edit of [null, [], {provider:'opencode'}, {model:42}, {effort:true}, {permissionMode:'plan'}]) {
    await assert.rejects(validateAuxiliary(edit));
  }
  for (const model of ['', '  ']) {
    assert.equal((await validateAuxiliary({model})).model, '');
  }
  assert.equal(probe.mock.callCount(), 0);
  await assert.rejects(validateAuxiliary({ model: 'bad' }), /Unknown model/);
  assert.equal((await validateAuxiliary({ model: 'fixture/model' })).model, 'fixture/model');
  const enabled = validateDigestSettings({ enabled: true, idleMinutes: 5 });
  assert.deepEqual(validateDigestSettings({ enabled: false }, enabled), { ...enabled, enabled: false });
});
