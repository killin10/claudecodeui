import { fireEvent, render } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { highlightTranscriptTarget } from '@/shared/utils';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => { vi.unstubAllGlobals(); });

const source = '--- a/list\n+++ b/list\n@@ -1 +1 @@\n-- old\n+- new\n\n unchanged\n-\n+<script>literal</script>';

test.each(['diff', 'Patch'])('chat %s keeps row colors, selection text and the original copy payload', async language => {
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const { container, getByTitle, findByTitle } = render(<Markdown>{`\`\`\`${language}\n${source}\n\`\`\``}</Markdown>);
  const code = container.querySelector('pre > code')!;
  expect(code.textContent).toBe(source);
  const rows = Array.from(code.children);
  expect(rows.slice(0, 3).every(row => row.classList.contains('text-muted-foreground'))).toBe(true);
  expect(rows[3].className).toContain('bg-red-50');
  expect(rows[4].className).toContain('bg-green-50');
  expect(rows[3].firstElementChild?.textContent).toBe('-');
  expect(rows[4].firstElementChild?.textContent).toBe('+');
  const context = rows.find(row => row.textContent === ' unchanged')!;
  expect(context.className).not.toMatch(/bg-|text-muted/);
  fireEvent.click(getByTitle('codeBlock.copyCode'));
  await findByTitle('codeBlock.copied');
  expect(writeText).toHaveBeenCalledWith(source);
});

test('a quote spanning list changes jumps to the diff rather than the entire message', () => {
  const { container } = render(<Markdown className="prose">{`Intro\n\n~~~diff\n${source}\n~~~`}</Markdown>);
  const pre = container.querySelector('pre')!;
  pre.scrollIntoView = vi.fn();
  highlightTranscriptTarget(container, '-- old\n+- new');
  expect(pre.classList.contains('search-highlight-flash')).toBe(true);
});

test('transcript export retains styled, inert diff source', () => {
  const html = renderToStaticMarkup(
    <TranscriptRenderContext.Provider value={{ isExporting: true }}>
      <Markdown>{`~~~diff\n${source}\n~~~`}</Markdown>
    </TranscriptRenderContext.Provider>,
  );
  const container = new DOMParser().parseFromString(html, 'text/html');
  expect(container.querySelector('script')).toBeNull();
  expect(container.querySelector('pre code')?.textContent).toBe(source);
  expect(container.querySelector('pre .bg-green-50')?.textContent).toBe('+- new');
});
