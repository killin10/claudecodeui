import { Fragment, useState } from 'react';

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
  const color = line[0] === '+' ? COLORS['+'] : COLORS['-'];
  return (
    <div className={`whitespace-pre-wrap py-0.5 pl-8 pr-3 ${color}`}>
      <span className="-ml-5 inline-block w-5 font-bold">{line[0]}</span><span dir="auto">{line.slice(1)}</span>
    </div>
  );
}

// Only unprefixed Git headers start a file. A hunk may itself contain "---" or "+++".
const FILE_START = /^diff --git a\/((?:profile|memory(?:\/[a-z0-9][a-z0-9_-]{0,63})?)\.md) b\/\1$/gm;
const COLORS = {
  '+': 'bg-green-50 text-green-800 dark:bg-green-950/60 dark:text-green-200',
  '-': 'bg-red-50 text-red-800 dark:bg-red-950/60 dark:text-red-200',
  '@': 'bg-muted text-muted-foreground',
  ' ': '',
};

function UnifiedFile({ file, patch, expanded }: { file: string; patch: string; expanded: boolean }) {
  // Do not mount long patches for closed cards in the transcript.
  const [open, setOpen] = useState(expanded);
  const start = patch.indexOf('\n@@ ');
  const changes = start < 0 ? '' : patch.slice(start);
  const added = changes.match(/^\+/gm)?.length ?? 0;
  const removed = changes.match(/^-/gm)?.length ?? 0;
  // Group neighboring lines of one color so thousands of additions need only one span.
  const runs: { color: string; text: string }[] = [];
  if (open) {
    let inHunk = false;
    for (const line of patch.split(/(?<=\n)/)) {
      if (line.startsWith('@@ ')) inHunk = true;
      const color = !inHunk || line[0] === '@' ? COLORS['@']
        : line[0] === '+' || line[0] === '-' ? COLORS[line[0]] : COLORS[' '];
      const last = runs.at(-1);
      if (last?.color === color) last.text += line;
      else runs.push({color, text:line});
    }
  }
  return (
    <details dir="ltr" open={open} onToggle={event => setOpen(event.currentTarget.open)}
      className="min-w-0 overflow-hidden rounded-md border border-border bg-background font-mono text-xs leading-5">
      <summary data-quote-ignore="true" className="cursor-pointer bg-muted px-3 py-2">
        <code className="font-semibold">{file}</code>{' '}
        <span className="inline-flex gap-2 tabular-nums">
          <span className="text-green-800 dark:text-green-200">+{added}</span>
          <span className="text-red-800 dark:text-red-200">-{removed}</span>
        </span>
      </summary>
      {open && <pre tabIndex={0} aria-label={file}
        className="m-0 max-h-[min(55vh,32rem)] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {runs.map((run,i) => <span key={i} className={'block px-3 ' + run.color}>{run.text}</span>)}
      </pre>}
    </details>
  );
}

/** RozPage and ConsolidationSettings render the same plain-text patches and legacy excerpts. */
export function MemoryDiff({ text, expanded = false }: { text: string; expanded?: boolean }) {
  const files = Array.from(text.matchAll(FILE_START));
  if (files.length) {
    const summary = text.slice(0,files[0].index).trimEnd();
    return (
      <div className="min-w-0 space-y-2 whitespace-normal text-sm text-foreground [overflow-wrap:anywhere]">
        {summary && <div className="space-y-1">{summary.split('\n').map((line,i) =>
          <p key={i} dir="auto">{line}</p>)}</div>}
        {files.map((match,i) => <UnifiedFile key={match[1]} file={match[1]}
          patch={text.slice(match.index,files[i+1]?.index)} expanded={expanded} />)}
      </div>
    );
  }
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
