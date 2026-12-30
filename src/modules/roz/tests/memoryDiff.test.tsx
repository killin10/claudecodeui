import { fireEvent, render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MemoryDiff } from '@/modules/roz/MemoryDiff';

describe('Roz memory diff', () => {
  it('collapses unified patches by file, counts real changes and expands all plain text', async () => {
    const patch = (file: string) => 'diff --git a/'+file+' b/'+file+'\n--- a/'+file+'\n+++ b/'+file+
      '\n@@ -1,2 +1,2 @@\n-'+'x'.repeat(1600)+'\n+<img src="x">\n context\n@@ -20 +20 @@\n--- old\n+++ new\n';
    const view = render(<MemoryDiff text={'profile.md · 修改偏好\nmemory.md · 新增规则\n'+patch('profile.md')+patch('memory.md')} />);
    expect(view.container.querySelectorAll('details')).toHaveLength(2);
    expect(view.getAllByText('+2')).toHaveLength(2);
    expect(view.getAllByText('-2')).toHaveLength(2);
    expect(view.container.querySelector('pre')).toBeNull();
    fireEvent.click(view.getByText('memory.md'));
    const body = (await view.findByText('memory.md')).closest('details');
    await waitFor(() => expect(body?.querySelector('pre')?.textContent).toBe(patch('memory.md')));
    expect(view.container.querySelector('img')).toBeNull();
  });

  it('separates Markdown bullets from the change markers without inserting text into a quote', () => {
    const text = 'memory.md · 更新规则\n第二行\nmemory.md\n@@ 12 @@\n-- 旧规则\n+- 外发前确认…';
    const view = render(<MemoryDiff text={text} />);
    expect(view.container.textContent).toBe(text);
    expect(view.getByText(/更新规则/).textContent).toBe('memory.md · 更新规则\n第二行');
    expect(view.getByText('@@ 12 @@').textContent).toBe('@@ 12 @@');
    const added = view.getByText('- 外发前确认…');
    const removed = view.getByText('- 旧规则');
    expect(added.previousElementSibling?.textContent).toBe('+');
    expect(removed.previousElementSibling?.textContent).toBe('-');
    expect(added.parentElement?.className).toMatch(/bg-green-.*dark:bg-green-/);
    expect(removed.parentElement?.className).toMatch(/bg-red-.*dark:bg-red-/);
  });

  it('groups files and keeps empty changes, whitespace, literal markup and a truncated final header', () => {
    const text = 'profile.md\n@@ 1 @@\n-\n+  <img src="x">\n…\nmemory/build_2.md\n@@ 7 @@\n+新内容\nmemory/next.md\n@@ 1…';
    const { container, getByText } = render(<MemoryDiff text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector('img')).toBeNull();
    const files = container.querySelectorAll('code');
    expect(Array.from(files, node => node.textContent)).toEqual(['profile.md', 'memory/build_2.md']);
    expect(files[0].parentElement?.contains(getByText('@@ 1 @@'))).toBe(true);
    expect(files[1].parentElement?.contains(getByText('新内容'))).toBe(true);
  });

  it.each([
    'Daily notes', '暂无变更\n- 项目\n+ 说明', 'memory/build.md\n+new fact',
    'notes.md\n@@ 1 @@\n+example', 'memory.md\n@@ 1 @@\n正文\n+示例',
    'memory.md · 摘要\nmemory.md\n@@ 1…', '  \n\n', '',
  ])('preserves unrecognized text without highlighting: %j', text => {
    const { container } = render(<MemoryDiff text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector('code, span')).toBeNull();
  });
});
