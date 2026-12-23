import { Fragment } from 'react';

const MEMORY_FILE = /^(?:profile|memory(?:[\\/][a-z0-9][a-z0-9_-]{0,63})?)\.md\r?$/;
const HUNK = /^@@ \d+ @@\r?$/;
const CHANGE = /^[+-]/;

type Block = { file?: string; lines: string[] };

function parseMemoryDiff(text: string) {
  const lines = text.split('\n');
  const blocks: Block[] = [];
  for (const [i, line] of lines.entries()) {
    // Require the store's file + hunk + change sequence, not just a Markdown bullet.
    if (i + 2 < lines.length && MEMORY_FILE.test(line) && HUNK.test(lines[i + 1]) && CHANGE.test(lines[i + 2])) {
      blocks.push({ file: line, lines: [] });
      continue;
    }
    const current = blocks.at(-1);
    if (!current || (current.file && !HUNK.test(line) && !CHANGE.test(line) && line !== '…')) {
      blocks.push({ lines: [line] });
    } else {
      current.lines.push(line);
    }
  }
  return blocks;
}

function DiffLine({ line }: { line: string }) {
  if (!CHANGE.test(line)) return <div className="bg-muted/40 px-3 py-0.5 text-muted-foreground">{line}</div>;
  const color = line[0] === '+'
    ? 'bg-green-50 text-green-800 dark:bg-green-950/60 dark:text-green-200'
    : 'bg-red-50 text-red-800 dark:bg-red-950/60 dark:text-red-200';
  return (
    <div className={`whitespace-pre-wrap py-0.5 pl-8 pr-3 ${color}`}>
      <span className="-ml-5 inline-block w-5 font-bold">{line[0]}</span><span dir="auto">{line.slice(1)}</span>
    </div>
  );
}

/** RozPage and ConsolidationSettings share the same memory excerpt and full diff format. */
export function MemoryDiff({ text }: { text: string }) {
  return (
    <div className="min-w-0 space-y-2 whitespace-normal text-sm text-foreground [overflow-wrap:anywhere]">
      {/* Keep the original line breaks in textContent without adding visual rows between blocks. */}
      {parseMemoryDiff(text).map(({ file, lines }, index) => (
        <Fragment key={index}>
          {index > 0 && '\n'}
          {file ? (
            <div dir="ltr" className="overflow-hidden hyphens-none rounded-md border border-border bg-background font-mono text-xs leading-5">
              <code className="block rounded-t-md border-b border-border bg-muted px-3 py-1 font-semibold">{file}</code>
              {lines.map((line, i) => (
                <Fragment key={i}>{'\n'}<DiffLine line={line} /></Fragment>
              ))}
            </div>
          ) : <div dir="auto" className="whitespace-pre-wrap leading-relaxed">{lines.join('\n')}</div>}
        </Fragment>
      ))}
    </div>
  );
}
