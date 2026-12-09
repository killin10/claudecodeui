import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';

import '@/modules/i18n';
import CommandMenu from '@/modules/chat/composer/CommandMenu';

test('groups Pi native commands under Built-in Commands and skills under Skills without overwriting native descriptions', () => {
  render(
    <CommandMenu
      isOpen
      onClose={() => {}}
      commands={[
        { name: '/clear', description: 'Start a fresh context and keep the chat history', namespace: 'builtin', type: 'built-in' },
        { name: '/help', description: 'Pi native help', namespace: 'builtin', type: 'native' },
        { name: '/compact', description: 'Compact Pi context', namespace: 'builtin', type: 'native' },
        { name: '/skill:review', description: 'Review PR changes', namespace: 'skill', type: 'skill' },
      ]}
    />,
  );

  expect(screen.getByText('Built-in Commands')).toBeTruthy();
  expect(screen.getByText('Skills')).toBeTruthy();
  expect(screen.queryByText('pi')).toBeNull();
  // Native /help keeps its provider description rather than Claude's locale text.
  expect(screen.getByText('Pi native help')).toBeTruthy();
  expect(screen.getByText('Compact Pi context')).toBeTruthy();
  expect(screen.getByText('Review PR changes')).toBeTruthy();
});
