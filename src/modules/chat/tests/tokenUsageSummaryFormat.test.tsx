import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it, vi } from 'vitest';

import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const shownUsage = (usage: Record<string, unknown> | null) => {
  const { getByRole, unmount } = render(<TokenUsageSummary usage={usage} />);
  const text = getByRole('button').textContent;
  unmount();
  return text;
};

describe('TokenUsageSummary count', () => {
  it('carries a count that rounds up into the next unit', () => {
    assert.equal(shownUsage({ used: 9_949 }), '9.9K / —');
    assert.equal(shownUsage({ used: 9_960 }), '10K / —');
    assert.equal(shownUsage({ used: 376_000 }), '376K / —');
    assert.equal(shownUsage({ used: 999_499 }), '999K / —');
    assert.equal(shownUsage({ used: 999_600 }), '1.0M / —');
    assert.equal(shownUsage({ used: 9_960_000 }), '10M / —');
  });
});

it('shows the current context and window with a percentage calculated before rounding', () => {
  assert.equal(shownUsage({ used: 108609, total: 1000000, cumulative: { used: 1154962629 } }), '109K / 1.0M (10.9%)');
  assert.equal(shownUsage({ used: 0, inputTokens: 50, total: 200000 }), '0 / 200K (0%)');
  assert.equal(shownUsage({ breakdown: { input: 700, output: 300 }, total: 10000 }), '1.0K / 10K (10%)');
});

it('keeps known values when context is unavailable or the window is missing', () => {
  assert.equal(shownUsage({ used: 0, total: 200000, contextUnavailable: true }), '— / 200K');
  assert.equal(shownUsage({ used: 50, total: 0 }), '50 / —');
  assert.equal(shownUsage(null), '— / —');
});
