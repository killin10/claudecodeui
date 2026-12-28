import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';

const { readFileBlob } = vi.hoisted(() => ({
  readFileBlob: vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image']) })),
}));
vi.mock('@/shared/api', () => ({ api: { readFileBlob } }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const file = { name: 'architecture.svg', path: '/repo/architecture.svg', projectId: 'p' };
const create = vi.fn((_blob: Blob) => 'blob:preview');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = vi.fn();
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('the sidebar expands inert SVG without re-fetching and Escape closes only the modal', async () => {
  const close = vi.fn();
  render(<CodeEditor file={file} isSidebar onClose={close} />);
  const trigger = await screen.findByRole('button', { name: 'filePreview.expandImage' });
  expect(create.mock.calls[0][0].type).toBe('image/svg+xml');
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: file.name });
  expect(within(dialog).getByRole('img').getAttribute('src')).toBe('blob:preview');
  expect(within(dialog).getByTitle('diagram.zoomIn')).toBeTruthy();
  expect(readFileBlob).toHaveBeenCalledTimes(1);
  expect(document.body.style.overflow).toBe('hidden');
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(document.body.style.overflow).toBe('');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('dialog').previousElementSibling!);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(within(screen.getByRole('dialog')).getByTitle('actions.close'));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

test('switching files discards an expanded image and keeps the bitmap tab action', async () => {
  const { rerender } = render(<CodeEditor file={file} isSidebar onClose={vi.fn()} />);
  fireEvent.click(await screen.findByTitle('filePreview.expandImage'));
  const next = { ...file, path: '/repo/photo.webp', name: 'photo.webp' };
  rerender(<CodeEditor file={next} isSidebar onClose={vi.fn()} />);
  expect(await screen.findByRole('img', { name: next.name })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('link')).toBeTruthy();
});
