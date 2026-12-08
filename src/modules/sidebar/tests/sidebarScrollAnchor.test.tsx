import React, { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useSidebarScrollAnchor } from '@/modules/sidebar/hooks/useSidebarScrollAnchor';

function List({ ids }: { ids: string[] }) {
  // Install geometry before the anchor's layout effect reads it.
  useLayoutEffect(() => {
    const node = document.querySelector<HTMLElement>('[data-testid="list"]')!;
    node.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    [...node.children].forEach((child, index) => {
      child.getBoundingClientRect = () => ({ top: index * 30 - node.scrollTop, bottom: (index + 1) * 30 - node.scrollTop } as DOMRect);
    });
  });
  const ref = useSidebarScrollAnchor('conversations');
  return <div ref={ref} data-testid="list">{ids.map(id => <div key={id} data-sidebar-session-id={id}>{id}</div>)}</div>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('insertion and removal above the visible session retain its viewport position', () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  const view = render(<List ids={['a', 'b', 'c', 'd']} />);
  const node = view.getByTestId('list');
  act(() => {
    node.scrollTop = 35;
    node.dispatchEvent(new Event('scroll'));
    frames.shift()?.(16);
  });
  view.rerender(<List ids={['new', 'a', 'b', 'c', 'd']} />);
  expect(node.scrollTop).toBe(65);
  view.rerender(<List ids={['new', 'b', 'c', 'd']} />);
  expect(node.scrollTop).toBe(35);
  view.unmount();
});

test('coalesces rapid scroll events into one animation frame and cancels pending rAF on unmount', () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });

  const view = render(<List ids={['a', 'b', 'c']} />);
  const node = view.getByTestId('list');

  act(() => {
    node.scrollTop = 10;
    node.dispatchEvent(new Event('scroll'));
    node.scrollTop = 20;
    node.dispatchEvent(new Event('scroll'));
    node.scrollTop = 30;
    node.dispatchEvent(new Event('scroll'));
  });
  expect(rafSpy).toHaveBeenCalledTimes(1);

  act(() => {
    for (const [id, cb] of frames) {
      frames.delete(id);
      cb(16);
    }
  });

  // Trigger a new scroll and unmount before the next frame fires.
  act(() => {
    node.scrollTop = 45;
    node.dispatchEvent(new Event('scroll'));
  });
  expect(rafSpy).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(cancelSpy).toHaveBeenCalledWith(2);
});
