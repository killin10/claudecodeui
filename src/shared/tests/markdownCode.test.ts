import { readFileSync } from 'node:fs';

import postcss from 'postcss';
import { expect, it } from 'vitest';

// Vitest doesn't load the Tailwind stylesheet. Match the source rules against
// both Markdown trees so a broad transcript override can't silently return.
it('keeps the inline pill and emergency wrapping off fenced code', () => {
  const message = document.createElement('div');
  message.className = 'chat-message';
  message.innerHTML = `
    <div class="prose"><code class="markdown-inline-code"></code><pre><code></code></pre></div>
    <div class="task-markdown prose"><p><code></code></p><pre><code></code></pre></div>
  `;
  const css = postcss.parse(readFileSync('src/index.css', 'utf8'));
  for (const node of message.querySelectorAll('pre, code')) {
    const rules: string[] = [];
    css.walkRules(rule => {
      if (!rule.selector.includes('code') && !rule.selector.includes('.chat-message pre')) return;
      if (node.matches(rule.selector)) rules.push(rule.toString());
    });
    const matched = rules.join('\n');
    expect(matched).not.toContain('break-all');
    if (node.closest('pre')) {
      expect(matched).not.toMatch(/bg-muted|pre-wrap|inline-block/);
    } else {
      expect(matched).toContain('word-break: normal');
      expect(matched).toContain('overflow-wrap: break-word');
      expect(matched).toContain('font-size: 0.85em');
      for (const utility of ['inline-block', 'max-w-full', 'font-normal', 'bg-muted/75']) {
        expect(matched).toContain(utility);
      }
    }
  }
});
