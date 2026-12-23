import { render } from '@testing-library/react';
import { expect, test } from 'vitest';

import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';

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
