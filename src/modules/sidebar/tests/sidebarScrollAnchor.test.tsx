import React, { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useSidebarScrollAnchor } from '@/modules/sidebar/hooks/useSidebarScrollAnchor';

function List({ ids, listRevision }: { ids: string[]; listRevision?: unknown }) {
  // Install geometry before the anchor's layout effect reads it.
  useLayoutEffect(() => {
    const node = document.querySelector<HTMLElement>('[data-testid="list"]')!;
    node.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    [...node.children].forEach((child, index) => {
      child.getBoundingClientRect = () => ({ top: index * 30 - node.scrollTop, bottom: (index + 1) * 30 - node.scrollTop } as DOMRect);
    });
  });
  const ref = useSidebarScrollAnchor('conversations', listRevision);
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

test.each(['pointerup', 'pointercancel', 'blur'])('does not compensate while pressed; resumes after %s', event => {
  const view = render(<List ids={['pin', 'a', 'b', 'c']} />);
  const node = view.getByTestId('list');
  node.scrollTop = 35;
  view.rerender(<List ids={['pin', 'a', 'b', 'c']} />);
  node.children[1].dispatchEvent(new Event('pointerdown', { bubbles: true }));
  view.rerender(<List ids={['new', 'pin', 'a', 'b', 'c']} />);
  expect(node.scrollTop).toBe(35);
  window.dispatchEvent(new Event(event));
  view.rerender(<List ids={['other', 'new', 'pin', 'a', 'b', 'c']} />);
  expect(node.scrollTop).toBe(65);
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

test('skips stale anchor compensation and cancels pending scroll rAF when listRevision commits mid-scroll', () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });

  const view = render(<List ids={['a', 'b', 'c', 'd', 'e']} listRevision={0} />);
  const node = view.getByTestId('list');

  // Establish an initial settled anchor at scrollTop = 30.
  act(() => {
    node.scrollTop = 30;
    node.dispatchEvent(new Event('scroll'));
    for (const [id, cb] of frames) {
      frames.delete(id);
      cb(16);
    }
  });

  // User scrolls further down, scheduling a rAF that has not flushed yet.
  act(() => {
    node.scrollTop = 95;
    node.dispatchEvent(new Event('scroll'));
  });
  expect(frames.size).toBe(1);

  // A listRevision update commits before the scroll rAF fires: scrollTop must NOT snap backward.
  view.rerender(<List ids={['new-1', 'a', 'b', 'c', 'd', 'e']} listRevision={1} />);
  expect(node.scrollTop).toBe(95);
  expect(cancelSpy).toHaveBeenCalledWith(2);
  expect(frames.size).toBe(0);

  // Subsequent list commits with no pending scroll rAF anchor against the freshly captured position.
  view.rerender(<List ids={['new-2', 'new-1', 'a', 'b', 'c', 'd', 'e']} listRevision={2} />);
  expect(node.scrollTop).toBe(125);
  view.unmount();
});
