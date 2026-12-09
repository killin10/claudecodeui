import { render } from '@testing-library/react';
import { expect, test } from 'vitest';

import { CollapsibleSection } from '@/modules/chat/tools/CollapsibleSection';

test('CollapsibleSection left-aligns and truncates long multiline tool names inside its trigger button', () => {
  const longCommand = 'python3 - /tmp/a.json <<\'PY\'\nimport json\nprint("hello")\nPY';
  const view = render(
    <CollapsibleSection toolName={longCommand} title="Parameters">
      <div>details</div>
    </CollapsibleSection>,
  );

  const trigger = view.getByRole('button');
  expect(trigger.className).toContain('text-left');
  expect(trigger.className).toContain('min-w-0');

  const toolLabel = view.getByTitle(longCommand, { normalizer: (value) => value });
  expect(toolLabel.className).toContain('text-left');
  expect(toolLabel.className).toContain('truncate');
  expect(toolLabel.className).toContain('min-w-0');
});
