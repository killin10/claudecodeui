import { render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import { Markdown } from '@/modules/chat/transcript/Markdown';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/modules/code-editor', () => ({
  MermaidDiagram: ({ code }: { code: string }) => <div data-testid="mermaid">{code}</div>,
  SvgDiagram: ({ code }: { code: string }) => <div data-testid="svg">{code}</div>,
}));

test.each([['SvG', '<svg><path/></svg>'], ['MERMAID', 'graph LR; A-->B']])(
  'chat routes only closed %s fences and exports portable source', (lang, code) => {
    const start = '```' + lang + '\n' + code;
    const complete = start + '\n```';
    const { container, rerender, getByTestId } = render(<Markdown>{start}</Markdown>);
    expect(container.querySelector('pre')?.textContent).toBe(code);
    rerender(<Markdown>{complete}</Markdown>);
    expect(getByTestId(lang.toLowerCase()).textContent).toBe(code);
    rerender(
      <TranscriptRenderContext.Provider value={{ isExporting: true }}>
        <Markdown>{complete}</Markdown>
      </TranscriptRenderContext.Provider>,
    );
    expect(container.querySelector('pre')?.textContent).toBe(code);
    expect(container.querySelector('button, img')).toBeNull();
  },
);
