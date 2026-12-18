import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';
import MermaidDiagram from '@/modules/code-editor/markdown/MermaidDiagram';
import SvgDiagram from '@/modules/code-editor/markdown/SvgDiagram';

const { initialize, draw } = vi.hoisted(() => ({
  initialize: vi.fn(),
  draw: vi.fn(async (_id: string, code: string) => ({ svg: '<svg><title>' + code + '</title></svg>' })),
}));
vi.mock('mermaid', () => ({ default: { initialize, render: draw } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/shared/api', () => ({
  api: { readFile: async () => ({ ok: true }) },
  readApiJson: async () => ({ content: 'graph LR; A-->B' }),
}));
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) =>
    <textarea value={value} onChange={event => onChange(event.target.value)} />,
}));

const create = vi.fn((_blob: Blob) => 'blob:diagram');
const revoke = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('SVG is a cleaned, local image on a light canvas, even in dark mode', async () => {
  const code = '<svg viewBox="0 0 20 20" onload="bad()"><script>bad()</script><foreignObject>bad()</foreignObject>'
    + '<path onmouseover="bad()" d="M0 0L5 5"/><image href="https://example.invalid/x"/></svg>';
  const { container, unmount } = render(<SvgDiagram code={code} />);
  const img = await screen.findByRole('img');
  expect(img.getAttribute('src')).toBe('blob:diagram');
  expect(img.closest('.bg-white')).toBeTruthy();
  expect(img.closest('a')).toBeNull();
  expect(container.querySelector('path[d="M0 0L5 5"]')).toBeNull();
  const blob = create.mock.calls[0][0];
  expect(blob.type).toBe('image/svg+xml;charset=utf-8');
  const clean = await new Promise<string>(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
  expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(clean).toContain('M0 0L5 5');
  expect(clean).not.toMatch(/bad\(|script|foreignObject|onload|onmouseover|https:/i);
  unmount();
  expect(revoke).toHaveBeenCalledWith('blob:diagram');
});

test('a namespaced image falls back to its source on decode failure', () => {
  const code = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
  const { container } = render(<SvgDiagram code={code} />);
  fireEvent.error(screen.getByRole('img'));
  expect(container.querySelector('pre')?.textContent).toBe(code);
  expect(revoke).toHaveBeenCalledWith('blob:diagram');
});

test.each(['<svg><path/>', '<svg><g></svg>', '<g><svg></svg></g>'])('rejects incomplete or invalid XML: %s', code => {
  const { container } = render(<SvgDiagram code={code} />);
  expect(container.querySelector('pre')?.textContent).toBe(code);
  expect(create).not.toHaveBeenCalled();
});

test('Mermaid keeps source selectable and supports copy, zoom, wheel, fit and Escape', async () => {
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const code = 'graph TD; Start-->End';
  const { container } = render(<MermaidDiagram code={code} />);
  fireEvent.click(await screen.findByTitle('diagram.source'));
  expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark', securityLevel: 'strict' }));
  expect(container.querySelector('pre')?.textContent).toBe(code);
  expect(container.querySelector('pre')?.closest('[data-quote-ignore]')).toBeNull();
  fireEvent.click(screen.getByTitle('diagram.copy'));
  await screen.findByTitle('diagram.copied');
  expect(writeText).toHaveBeenCalledWith(code);
  fireEvent.click(screen.getByTitle('diagram.chart'));
  expect(container.querySelector('[data-quote-ignore] svg title')?.textContent).toBe(code);
  fireEvent.click(screen.getByTitle('actions.fullscreen'));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByTitle('diagram.zoomIn'));
  expect(dialog.getByText('125%')).toBeTruthy();
  fireEvent.wheel(dialog.getByText(code), { deltaY: -100 });
  expect(dialog.queryByText('125%')).toBeNull();
  fireEvent.click(dialog.getByTitle('diagram.fit'));
  expect(dialog.getByText('100%')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('invalid Mermaid never leaves the previous diagram on screen', async () => {
  const { rerender, container } = render(<MermaidDiagram code="graph LR; A-->B" />);
  await screen.findByTitle('diagram.source');
  fireEvent.click(screen.getByTitle('actions.fullscreen'));
  draw.mockRejectedValueOnce(new Error('parse'));
  rerender(<MermaidDiagram code="unfinished" />);
  await waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
  expect(container.querySelector('pre')?.textContent).toBe('unfinished');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('Markdown preview routes both diagram fences case-insensitively', async () => {
  render(<MarkdownPreview content={'~~~SvG\n<svg><rect/></svg>\n~~~\n~~~MERMAID\ngraph TD; A-->B\n~~~'} />);
  await screen.findByRole('img');
  await waitFor(() => expect(draw).toHaveBeenCalledWith(expect.any(String), 'graph TD; A-->B'));
});

test.each(['flow.mmd', 'flow.mermaid'])('%s previews the current buffer and returns to editing', async name => {
  const close = vi.fn();
  render(<CodeEditor file={{ name, path: '/repo/' + name, projectId: 'p' }} onClose={close} />);
  const input = await screen.findByDisplayValue('graph LR; A-->B');
  fireEvent.change(input, { target: { value: 'graph LR; B-->C' } });
  fireEvent.click(screen.getByTitle('diagram.preview'));
  await screen.findByTitle('diagram.source');
  expect(draw).toHaveBeenCalledWith(expect.any(String), 'graph LR; B-->C');
  fireEvent.click(screen.getByTitle('diagram.edit'));
  expect(screen.getByDisplayValue('graph LR; B-->C')).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
});
