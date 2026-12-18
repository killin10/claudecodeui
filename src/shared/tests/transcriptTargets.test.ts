import { describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/shared/types';
import { highlightTranscriptTarget, transcriptRowKeys } from '@/shared/utils';

describe('transcript row identity', () => {
  it('preserves duplicate row keys across fresh projections, clipping and inserted host events', () => {
    const row = { type: 'assistant', timestamp: 1, id: 'one "shared" id' };
    const thought = { ...row, isThinking: true };
    const event: ChatMessage = { ...row, hostEvent: { id: '1', anchorId: 'roz-event-1', data: null } };
    const keys = transcriptRowKeys([{ ...row }, thought, { ...row }, { ...row }]);
    const visible = transcriptRowKeys([{ ...thought }, { ...row }, event, { ...row }]);
    expect(new Set(keys).size).toBe(4);
    expect([visible[0], visible[1], visible[3]]).toEqual(keys.slice(1));
    expect(visible[1]).not.toMatch(/[\s"]/);
  });
});

describe('quoted blocks', () => {
  it.each([
    ['echo hello', 'pre'],
    ['nested step', 'li'],
    ['first part\nsecond part', '[data-quote-paragraph]'],
    ['table value', 'tr'],
  ])('centers the start of %s without matching controls or parent blocks', (quote, selector) => {
    const row = document.createElement('div');
    row.innerHTML = `<div class="prose">
      <button>${quote}</button>
      <pre><code>echo <span>hello</span></code></pre>
      <ul><li>outer<ul><li>nested <em>step</em></li></ul></li></ul>
      <p>first part repeated</p>
      <div data-quote-paragraph>First <strong>part</strong></div><p>second part</p>
      <table><tbody><tr><td>table</td><td>value</td></tr></tbody></table>
    </div>`;
    const target = row.querySelector<HTMLElement>(selector === 'li' ? 'li li' : selector)!;
    target.scrollIntoView = vi.fn();
    highlightTranscriptTarget(row, quote);
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(row.querySelector('.search-highlight-flash')).toBe(target);
  });
});
