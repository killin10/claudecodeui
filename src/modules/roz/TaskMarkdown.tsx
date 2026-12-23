import { isValidElement, memo } from 'react';
import type { ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { MarkdownDiff } from '@/shared/ui';
import { isDiffFence } from '@/shared/utils';

// Keep ReactMarkdown's safe URL transform and scroll wide blocks independently.
const blocks = {
  table: ({ children }: ComponentProps<'table'>) => (
    <div className="my-2 max-w-full overflow-x-auto overscroll-x-contain">
      <table className="my-0 w-max min-w-full !max-w-none [&_td]:max-w-sm [&_th]:max-w-sm">{children}</table>
    </div>
  ),
  pre: ({ children }: ComponentProps<'pre'>) => {
    if (isValidElement<ComponentProps<'code'>>(children) && isDiffFence(children.props.className)) {
      return (
        <MarkdownDiff
          text={String(children.props.children ?? '')}
          className="my-3 rounded-md border border-border bg-background"
        />
      );
    }
    return (
      <pre className="max-w-full overflow-x-auto overscroll-x-contain whitespace-pre border border-border bg-muted/50 text-foreground [&_code]:whitespace-pre">
        {children}
      </pre>
    );
  },
};

/** Shared by Roz task details, event bodies and the read-only artifact viewer. */
export const TaskMarkdown = memo(function TaskMarkdown({ children }: { children: string }) {
  return (
    <div className="task-markdown prose prose-sm flow-root min-w-0 max-w-none break-words leading-[1.7] text-foreground/95 dark:prose-invert [&_li]:my-1.5 [&_ol]:my-2 [&_p]:my-2 [&_p]:whitespace-pre-line [&_ul]:my-2">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={blocks} skipHtml disallowedElements={['img']}>
        {children}
      </ReactMarkdown>
    </div>
  );
});
