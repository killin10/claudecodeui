import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';

const state = vi.hoisted(() => ({
  openSettings: vi.fn(), refreshProjectsSilently: vi.fn(), setActiveTab: vi.fn(),
  setShowSettings: vi.fn(), setSidebarOpen: vi.fn(), writeProvider: vi.fn(),
}));
vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({ useProjectEffectsState: () => state }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: vi.fn() }));
vi.mock('@/shared/selectedProvider', () => ({ writeSelectedProvider: state.writeProvider }));
afterEach(() => vi.unstubAllGlobals());

const target = '/roz#roz-event-42';
const unsafe = ['//example.org', '/\\example.org', '/\t/example.org', 'https://example.org', 'relative'];

it('prefers the event over a session, restores the Roz chat and keeps legacy messages working', () => {
  const serviceWorker = new EventTarget();
  vi.stubGlobal('navigator', { serviceWorker });
  const navigate = vi.fn();
  const setRozTab = vi.fn();
  render(<MemoryRouter><ProjectEffects navigate={navigate} setRozTab={setRozTab} /></MemoryRouter>);
  const send = (urlPath?: string, sessionId = 'app') => act(() => {
    serviceWorker.dispatchEvent(new MessageEvent('message', {
      data: { type: 'notification:navigate', provider: 'pi', urlPath, sessionId },
    }));
  });
  send(target);
  expect(navigate).toHaveBeenLastCalledWith(target);
  expect(setRozTab).toHaveBeenCalledWith('chat');
  expect(state.setShowSettings).toHaveBeenCalledWith(false);
  expect(state.writeProvider).not.toHaveBeenCalled();
  for (const url of [...unsafe, undefined]) {
    send(url);
    expect(navigate).toHaveBeenLastCalledWith('/session/app');
  }
  expect(state.writeProvider).toHaveBeenCalledWith('pi');
  send(undefined, '');
  expect(navigate).toHaveBeenLastCalledWith('/roz');
});

it.each([true, false])('service worker preserves fragments and rejects unsafe paths (existing window: %s)', async existing => {
  const openWindow = vi.fn();
  const client = { url: 'https://app.test/', focus: vi.fn(), postMessage: vi.fn() };
  const wrong = { ...client, url: 'https://app.test.evil/', focus: vi.fn() };
  let click: (event: unknown) => void;
  runInNewContext(readFileSync('public/sw.js', 'utf8'), { URL, self: {
    location: { origin: 'https://app.test' },
    clients: { matchAll: async () => existing ? [wrong, client] : [wrong], openWindow },
    addEventListener: (type: string, listener: typeof click) => { if (type === 'notificationclick') click = listener; },
  } });
  for (const urlPath of [target, ...unsafe, undefined]) {
    let done: Promise<void> | undefined;
    click!({ notification: { close: vi.fn(), data: { urlPath, sessionId: 'app' } },
      waitUntil: (promise: Promise<void>) => { done = promise; } });
    await done;
    const expected = urlPath === target ? target : '/session/app';
    expect(wrong.focus).not.toHaveBeenCalled();
    if (existing) {
      expect(client.focus).toHaveBeenCalled();
      expect(client.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'notification:navigate', urlPath: expected,
      }));
      expect(openWindow).not.toHaveBeenCalled();
    } else expect(openWindow).toHaveBeenLastCalledWith(expected);
  }
});
