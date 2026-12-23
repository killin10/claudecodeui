import { Fragment } from 'react';

// Bare --- and +++ change literal -- and ++; file headers require a separator.
const DIFF_HEADER = /^(?:@@+(?=[ \t]|$)|(?:---|\+\+\+|diff --git|index|new file mode|deleted file mode|rename from|rename to)[ \t])/;

function DiffRow({ line }: { line: string }) {
  const header = DIFF_HEADER.test(line);
  const changed = !header && (line[0] === '+' || line[0] === '-');
  let color = '';
  if (header) {
    color = 'bg-muted/60 text-muted-foreground';
  } else if (changed) {
    color = line[0] === '+'
      ? 'bg-green-50 text-green-800 dark:bg-green-950/60 dark:text-green-200'
      : 'bg-red-50 text-red-800 dark:bg-red-950/60 dark:text-red-200';
  }

  // A unified diff uses a space in the same column for unchanged lines.
  const hasMarker = changed || line[0] === ' ';
  return (
    <span className={`inline-block w-full px-3 align-top ${color}`}>
      {hasMarker && <span className="inline-block w-5 font-bold">{line[0]}</span>}
      {hasMarker ? line.slice(1) : line}
    </span>
  );
}

/** Roz tasks and chat transcripts share selectable diff rows inside their own code block frames. */
export function MarkdownDiff({ text, className }: { text: string; className: string }) {
  return (
    <pre dir="ltr" className={`not-prose max-w-full overflow-x-auto overscroll-x-contain whitespace-pre py-2 text-[0.8125rem] leading-5 text-foreground ${className}`}>
      {/* Override .chat-message * so row backgrounds span the full scroll width. */}
      <code className="block w-max min-w-full !max-w-none font-mono">
        {/* Inline boxes leave line breaks to the source so selection and textContent agree. */}
        {text.split('\n').map((line, index) => (
          <Fragment key={index}>
            {index > 0 && '\n'}
            {line && <DiffRow line={line} />}
          </Fragment>
        ))}
      </code>
    </pre>
  );
}
