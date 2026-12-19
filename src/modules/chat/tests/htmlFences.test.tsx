import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { HtmlSandboxFrame, MarkdownPreview } from '@/modules/code-editor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const code = '<h1>Example</h1>\n<script>document.title = "preview"</script>';

test.each(['chat', 'markdown'])('%s keeps HTML inert until requested and exports only source', async kind => {
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const view = (source: string, isExporting = false) => {
    const content = '~~~' + (kind === 'chat' ? 'HtMl' : 'HTM') + '\n' + source + '\n~~~';
    return (
      <TranscriptRenderContext.Provider value={{ isExporting }}>
        {kind === 'chat' ? <Markdown>{content}</Markdown> : <MarkdownPreview content={content} />}
      </TranscriptRenderContext.Provider>
    );
  };
  const { container, rerender } = render(view(code));
  expect(container.querySelector('iframe, script')).toBeNull();
  expect(container.querySelector('pre code span')).toBeTruthy();
  expect(container.querySelector('pre')?.textContent).toBe(code);
  fireEvent.click(screen.getByTitle('html.preview'));
  const frame = container.querySelector('iframe');
  expect(frame?.srcdoc).toBe(code);
  fireEvent.click(screen.getByTitle('html.refresh'));
  expect(container.querySelector('iframe')).not.toBe(frame);
  fireEvent.click(screen.getByTitle('diagram.copy'));
  await screen.findByTitle('diagram.copied');
  expect(writeText).toHaveBeenCalledWith(code);
  fireEvent.click(screen.getByTitle('actions.fullscreen'));
  const dialog = screen.getByRole('dialog');
  const expanded = dialog.querySelector('iframe');
  expect(expanded?.srcdoc.startsWith(code)).toBe(true);
  expect(expanded?.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals allow-popups');
  expect(expanded?.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(document.querySelectorAll('iframe')).toHaveLength(1);
  fireEvent(window, new MessageEvent('message', { source: window, data: 'html-preview:escape' }));
  expect(screen.getByRole('dialog')).toBe(dialog);
  fireEvent(window, new MessageEvent('message', { source: expanded?.contentWindow, data: 'html-preview:escape' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByTitle('actions.fullscreen'));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByTitle('actions.fullscreen'));
  fireEvent.click(within(screen.getByRole('dialog')).getByTitle('actions.close'));
  fireEvent.click(screen.getByTitle('diagram.source'));
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByTitle('html.preview'));
  rerender(view(code + '\n<p>more</p>'));
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByTitle('html.preview'));
  rerender(view(code, true));
  expect(container.querySelector('pre')?.textContent).toBe(code);
  expect(container.querySelector('iframe, button, script')).toBeNull();
});

test('export cannot mount a standalone frame', () => {
  const { container } = render(
    <TranscriptRenderContext.Provider value={{ isExporting: true }}>
      <HtmlSandboxFrame code={code} />
    </TranscriptRenderContext.Provider>,
  );
  expect(container.querySelector('iframe, script')).toBeNull();
  expect(container.querySelector('pre')?.textContent).toBe(code);
});

test('inline code and single-line fences have no preview actions', () => {
  const content = '`<html>`\n\n~~~html\n<p>one</p>\n~~~';
  const { container } = render(<><Markdown>{content}</Markdown><MarkdownPreview content={content} /></>);
  expect(screen.queryByTitle('html.preview')).toBeNull();
  expect(container.querySelector('iframe')).toBeNull();
});
