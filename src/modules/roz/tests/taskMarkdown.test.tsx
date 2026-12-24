import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';

const ops = vi.hoisted(() => ({ openFileInEditor: vi.fn(), openDirectory: vi.fn() }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ops }));
beforeEach(() => vi.clearAllMocks());

test.each([
  ['file:///tmp/方案%20v2.md#L12-L18', '/tmp/方案 v2.md', 12],
  ['file://localhost/tmp/%E5%8E%9F%E5%9E%8B.html:7:5', '/tmp/原型.html', 7],
  ['file:///tmp/a%2520b%23L2.png', '/tmp/a%20b#L2.png', null],
  ['file:///C:/work/doc.md', 'C:/work/doc.md', null],
  ['README.md:9', 'README.md', 9],
])('opens %s in the editor without browser navigation', (href, path, line) => {
  const view = render(<TaskMarkdown>{`[打开](${href})`}</TaskMarkdown>);
  expect(fireEvent.click(view.getByRole('link'))).toBe(false);
  expect(ops.openFileInEditor.mock.calls).toEqual([[path, line]]);
  expect(ops.openDirectory).not.toHaveBeenCalled();
});

test('dispatches decoded directory links only to the file tree', () => {
  const view = render(<TaskMarkdown>{'[目录](file:///tmp/浅色%20截图/)'}</TaskMarkdown>);
  expect(fireEvent.click(view.getByRole('link'))).toBe(false);
  expect(ops.openDirectory.mock.calls).toEqual([['/tmp/浅色 截图/']]);
  expect(ops.openFileInEditor).not.toHaveBeenCalled();
});

test.each(['/roz/tasks/t1#artifact-a', '/session/demo?x=1'])('routes %s in the SPA', href => {
  function Location() {
    const { pathname, search, hash } = useLocation();
    return <output>{pathname + search + hash}</output>;
  }
  const view = render(<MemoryRouter initialEntries={['/roz']}>
    <TaskMarkdown>{`[跳转](${href})`}</TaskMarkdown><Location />
  </MemoryRouter>);
  expect(fireEvent.click(view.getByRole('link'))).toBe(false);
  expect(view.getByRole('status').textContent).toBe(href);
  expect(ops.openFileInEditor).not.toHaveBeenCalled();
});

test.each(['http', 'https'])('opens %s URLs in an isolated tab even with a path label', scheme => {
  const href = scheme + '://example.org/file.md';
  const view = render(<TaskMarkdown>{`[src/file.md](${href})`}</TaskMarkdown>);
  const link = view.getByRole('link');
  expect(link.getAttribute('href')).toBe(href);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
});

test.each(['', 'javascript:alert(1)', 'JaVaScRiPt:alert(1).js:1', 'vbscript:msgbox(1)', 'data:text/html,foo'])(
  'never navigates or recovers a file from a blocked task link (%s)', href => {
    const view = render(<TaskMarkdown>{`[打开](${href}) [src/file.md](${href})`}</TaskMarkdown>);
    expect(view.container.querySelector('a')).toBeNull();
    for (const label of ['打开', 'src/file.md']) {
      const text = view.getByText(label);
      expect(text.tagName).toBe('SPAN');
      fireEvent.click(text);
    }
    expect(ops.openDirectory).not.toHaveBeenCalled();
    expect(ops.openFileInEditor).not.toHaveBeenCalled();
  },
);

test.each(['diff', 'PATCH'])('task %s separates signs without changing the source text', (language) => {
  const headers = [
    'diff --git a/list b/list', 'index abc..123 100644', 'new file mode 100644',
    'deleted file mode 100644', 'rename from old', 'rename to new',
    '--- a/list', '+++ b/list', '---\t/dev/null', '+++\tb/list', '@@ -1,2 +1,2 @@',
  ];
  const removed = ['-- old', '-old', '-', '---', '---literal'];
  const added = ['+- new', '+<img src=x>', '+', '+++', '+++literal'];
  const source = [...headers, ...removed, '', ...added, ' context', ' +literal'].join('\n');
  const { container } = render(<TaskMarkdown>{`~~~${language}\n${source}\n~~~`}</TaskMarkdown>);
  const code = container.querySelector('pre > code')!;
  expect(code.textContent).toBe(source + '\n');
  expect(code.querySelector('img')).toBeNull();
  const rows = Array.from(code.children);
  expect(rows.filter(row => row.classList.contains('text-muted-foreground')).map(row => row.textContent)).toEqual(headers);
  for (const [color, lines] of [['red', removed], ['green', added]] as const) {
    const changes = rows.filter(row => row.classList.contains(`bg-${color}-50`));
    expect(changes.map(row => row.textContent)).toEqual(lines);
    for (const row of changes) {
      expect(row.className).toContain(`text-${color}-800`);
      expect(row.className).toContain(`dark:bg-${color}-`);
      expect(row.className).toContain(`dark:text-${color}-`);
      expect(row.firstElementChild?.textContent).toBe(row.textContent?.[0]);
      expect(row.firstElementChild?.classList.contains('inline-block')).toBe(true);
    }
  }
  expect(rows.slice(-2).map(row => row.textContent)).toEqual([' context', ' +literal']);
  expect(rows.at(-1)?.firstElementChild?.textContent).toBe(' ');
});

test('a CRLF line ending is not a file header separator', () => {
  const { container } = render(<TaskMarkdown>{'~~~diff\r\n---\r\n+++\r\n context\r\n~~~'}</TaskMarkdown>);
  expect(container.querySelector('pre .bg-red-50')?.textContent?.trimEnd()).toBe('---');
  expect(container.querySelector('pre .bg-green-50')?.textContent?.trimEnd()).toBe('+++');
});

test('ordinary task fences use theme surfaces, scroll locally and leave inline code alone', () => {
  const { container } = render(<TaskMarkdown>{'`+inline`\n\n```\n-plain\n+plain\n```\n\n~~~diff-example\n+literal\n~~~'}</TaskMarkdown>);
  const inline = container.querySelector('p code')!;
  expect(inline.textContent).toBe('+inline');
  expect(inline.closest('pre')).toBeNull();
  const blocks = Array.from(container.querySelectorAll('pre'));
  expect(blocks.map(block => block.textContent)).toEqual(['-plain\n+plain\n', '+literal\n']);
  for (const block of blocks) {
    expect(block.className).toContain('bg-muted');
    expect(block.className).toContain('border-border');
    expect(block.className).toContain('text-foreground');
    expect(block.className).toContain('overflow-x-auto');
    expect(block.querySelector('code span')).toBeNull();
  }
});
