import { fromMarkdown } from 'mdast-util-from-markdown';

import { parseRozChoices } from '@shared/roz';

/** Roz's message slot accepts one literal top-level terminal fence, never nested Markdown examples. */
export function parseChatChoices(content: string) {
  if (!content.includes('```roz-choices')) return;
  const raw = content.trimEnd().replace(/\r\n/g, '\n');
  const marker = '\n```roz-choices\n';
  const start = raw.indexOf(marker);
  if (start < 1 || raw.indexOf('```roz-choices') !== start + 1 || raw.lastIndexOf('```roz-choices') !== start + 1 ||
      !raw.endsWith('\n```') || new TextEncoder().encode(raw.slice(start)).length > 4096) return;
  const [version, ...lines] = raw.slice(start + marker.length, -4).split('\n');
  if (version !== 'v1 single' && version !== 'v1 multiple') return;
  const items = lines.map((line, i) => {
    const match = /^- (\[推荐\] )?([^|]+?)(?: \| ([^|]+))?$/.exec(line);
    if (!match || match[2].trim().startsWith('[')) return;
    return { id: String(i + 1), label: match[2], ...(match[1] && { recommended: true }), ...(match[3] && { description: match[3] }) };
  });
  const choices = parseRozChoices({ mode: version.slice(3), items });
  if (!choices) return;
  let nodes;
  try {
    nodes = fromMarkdown(raw).children;
  } catch {
    return;
  }
  const last = nodes.at(-1);
  if (last?.type !== 'code' || last.lang !== 'roz-choices' || last.position?.start.offset !== start + 1 ||
      last.position.end.offset !== raw.length) return;
  // A question can be a heading or a list, with other blocks between it and the fence.
  const hasPrompt = nodes.slice(0, -1).some(node => {
    if (node.type === 'paragraph' || node.type === 'heading') return node.children.length > 0;
    return node.type === 'list' && node.children.some(item => item.children.some(block =>
      (block.type === 'paragraph' || block.type === 'heading') && block.children.length > 0));
  });
  if (!hasPrompt) return;
  return { body: raw.slice(0, start).trimEnd(), choices };
}
