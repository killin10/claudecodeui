import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import '@/modules/i18n';

describe('copy format menu placement', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { scenario: 'left assistant footer', viewport: 375, x: 64, width: 144, left: 64 },
    { scenario: 'left edge', viewport: 375, x: 2, width: 144, left: 8 },
    { scenario: 'right alignment with a wider label', viewport: 1280, x: 1200, width: 184, left: 1036 },
    { scenario: 'right edge', viewport: 375, x: 353, width: 184, left: 183 },
    { scenario: 'wide menu on a narrow screen', viewport: 320, x: 128, width: 208, left: 104 },
  ])('positions the measured menu at the $scenario', ({ viewport, x, width, left }) => {
    vi.stubGlobal('innerWidth', viewport);
    render(<MessageCopyControl content="Hello" messageType="assistant" />);
    const trigger = screen.getByRole('button', { name: 'Select copy format' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, 100, 20, 16));
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 72));

    fireEvent.click(trigger);
    const menu = screen.getByRole('button', { name: 'Copy as markdown' }).parentElement!;
    expect(menu.style.left).toBe(`${left}px`);
    expect(menu.style.top).toBe('120px');
  });

  it('still flips above a low trigger and closes on an outside click', () => {
    vi.stubGlobal('innerHeight', 640);
    render(<MessageCopyControl content="Hello" messageType="assistant" />);
    const trigger = screen.getByRole('button', { name: 'Select copy format' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(64, 600, 20, 16));

    fireEvent.click(trigger);
    const menu = screen.getByRole('button', { name: 'Copy as markdown' }).parentElement!;
    expect(menu.style.bottom).toBe('44px');
    fireEvent.mouseDown(document.body);
    expect(menu.isConnected).toBe(false);
  });
});
