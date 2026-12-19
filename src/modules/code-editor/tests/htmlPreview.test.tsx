import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import { HtmlSandboxFrame } from '@/modules/code-editor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/shared/api', () => ({
  api: { readFile: async () => ({ ok: true }) },
  readApiJson: async () => ({ content: '<p>saved</p>' }),
}));
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) =>
    <textarea value={value} onChange={event => onChange(event.target.value)} />,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const code = '<script>document.title = "preview"</script>';

function checkSandbox(frame: HTMLIFrameElement | null) {
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals allow-popups');
  expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame?.srcdoc).toBe(code);
}

test('the sandbox keeps an opaque origin and a light, non-quotable canvas', () => {
  const { container } = render(<HtmlSandboxFrame code={code} />);
  const frame = container.querySelector('iframe');
  checkSandbox(frame);
  expect(frame?.closest('.bg-white')).toBeTruthy();
  expect(frame?.closest('[data-quote-ignore="true"]')).toBeTruthy();
});

test.each(['demo.html', 'demo.HTM'])('%s starts at source and previews the edited buffer in either target', async name => {
  const popup = { document: document.implementation.createHTMLDocument(), opener: window };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const file = { name, path: '/repo/' + name, projectId: 'p', line: 1 };
  const close = vi.fn();
  const { container, rerender } = render(<CodeEditor file={file} onClose={close} />);
  const input = await screen.findByDisplayValue('<p>saved</p>');
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.change(input, { target: { value: code } });
  fireEvent.click(screen.getByTitle('html.preview'));
  expect(open).not.toHaveBeenCalled();
  const first = container.querySelector('iframe');
  checkSandbox(first);
  fireEvent.click(screen.getByTitle('html.refresh'));
  expect(container.querySelector('iframe')).not.toBe(first);
  checkSandbox(container.querySelector('iframe'));
  fireEvent.click(screen.getByTitle('actions.previewHtml'));
  expect(open).toHaveBeenCalledWith('', '_blank');
  expect(popup.opener).toBeNull();
  expect(popup.document.querySelector('meta[name="viewport"]')?.getAttribute('content')).toContain('width=device-width');
  checkSandbox(popup.document.querySelector('iframe'));
  fireEvent.click(screen.getByTitle('html.edit'));
  expect(screen.getByDisplayValue(code)).toBeTruthy();
  expect(screen.queryByTitle('html.refresh')).toBeNull();
  fireEvent.click(screen.getByTitle('html.preview'));
  rerender(<CodeEditor file={{ ...file, line: 2 }} onClose={close} />);
  expect(container.querySelector('iframe')).toBeNull();
  expect(close).not.toHaveBeenCalled();
});
