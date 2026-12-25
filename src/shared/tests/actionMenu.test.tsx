import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { ActionMenu } from '@/shared/ui/ActionMenu';

afterEach(cleanup);

const items = ['First', 'Last'].map(label => ({ key: label, label, onSelect: () => {} }));

it('leaves Tab and Shift+Tab inside the menu available to interactive headers', () => {
  const view = render(<ActionMenu label="Export" header={<input type="checkbox" />} items={items} />);
  const trigger = view.getByRole('button');
  fireEvent.click(trigger);
  const first = view.getByRole('menuitem', { name: 'First' });
  const checkbox = view.getByRole('checkbox');
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(true);
  expect(view.queryByRole('menu')).not.toBeNull();
  // jsdom does not advance focus after a Tab event.
  checkbox.focus();
  expect(fireEvent.keyDown(checkbox, { key: 'Tab' })).toBe(true);
  expect(view.queryByRole('menu')).not.toBeNull();
  fireEvent.keyDown(checkbox, { key: 'Tab', shiftKey: true });
  expect(view.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it.each([1, 2])('starts ArrowUp on the last enabled action from a header or container (%i items)', count => {
  const view = render(<ActionMenu label="Export" header={<input type="checkbox" />}
    items={[...items.slice(0, count), { ...items[0], key: 'disabled', disabled: true }]} />);
  fireEvent.click(view.getByRole('button'));
  for (const target of [view.getByRole('checkbox'), view.getByRole('menu')]) {
    target.focus();
    fireEvent.keyDown(target, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(view.getAllByRole('menuitem')[count - 1]);
  }
});

it('does not let a portal width select a focus policy', () => {
  const view = render(<ActionMenu label="Example" portal portalWidth={200} items={items} />);
  const trigger = view.getByRole('button');
  trigger.focus();
  fireEvent.click(trigger, { detail: 1 });
  expect(document.activeElement).toBe(trigger);
});
