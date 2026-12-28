import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import ImageViewer from '@/modules/file-tree/ImageViewer';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { readFileBlob: async () => ({ ok: true, blob: async () => new Blob(['svg']) }) },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('tree images use the zoom dialog, restore focus and release the typed blob on unmount', async () => {
  const create = vi.fn((_blob: Blob) => 'blob:tree');
  const revoke = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const file = { projectId: 'p', path: '/diagram.svg', name: 'diagram.svg' };
  const close = vi.fn();
  const button = document.body.appendChild(document.createElement('button'));
  button.focus();
  const { unmount } = render(<ImageViewer file={file} onClose={close} />);
  expect(await screen.findByRole('img', { name: file.name })).toBeTruthy();
  expect(create.mock.calls[0][0].type).toBe('image/svg+xml');
  expect(screen.getByTitle('diagram.fit')).toBeTruthy();
  screen.getByTitle('actions.close').focus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
  unmount();
  expect(document.activeElement).toBe(button);
  button.remove();
  expect(revoke).toHaveBeenCalledWith('blob:tree');
});
