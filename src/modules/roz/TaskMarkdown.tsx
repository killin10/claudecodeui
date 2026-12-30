import { isValidElement, memo, useMemo } from 'react';
import type { ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components, ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { usePaletteOps } from '@/modules/command-palette';
import { ReviewBlock } from '@/modules/roz/ReviewNotes';
import { MarkdownLink } from '@/shared/ui/MarkdownLink';
import { MarkdownDiff } from '@/shared/ui';
import { isDiffFence, markdownUrlTransform } from '@/shared/utils';

// Scroll wide blocks independently.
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

// Source offsets belong to one immutable artifact version. Keep list semantics and the existing table/code renderers.
function reviewBlocks(artifact: { id: string; title: string }): Components {
  const result: Record<string, (props: ExtraProps & ComponentProps<'li'>) => JSX.Element> = {};
  for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'pre', 'table'] as const) {
    result[tag] = ({ node, children, ...props }: ComponentProps<'li'> & ExtraProps) => {
      const Tag = tag === 'table' || tag === 'pre' ? blocks[tag] : tag;
      const anchor = `${artifact.id}:${tag}:${node?.position?.start.offset}`;
      const block = <ReviewBlock title={artifact.title} anchor={anchor}>
        {tag === 'li' ? children : <Tag>{children}</Tag>}
      </ReviewBlock>;
      return tag === 'li' ? <li {...props}>{block}</li> : block;
    };
  }
  return result;
}

/** Shared by Roz task details, Follow-up previews, event bodies and the read-only artifact viewer. */
export const TaskMarkdown = memo(function TaskMarkdown({ children, openFile, onNavigate, review }: {
  review?: { id: string; title: string };
  children: string;
  openFile?: (path: string, line: number | null) => void;
  onNavigate?: () => void;
}) {
  const { openFileInEditor, openDirectory } = usePaletteOps();
  const id = review?.id, title = review?.title;
  const annotations = useMemo(() => id && title != null ? reviewBlocks({ id, title }) : {}, [id, title]);
  const components = {
    ...blocks,
    ...annotations,
    a: ({ href, children: label }: ComponentProps<'a'>) => {
      // A sanitized destination is not a link, even if the label resembles a file.
      if (!href) return <span>{label}</span>;
      return (
        <MarkdownLink href={href} openFile={openFile ?? openFileInEditor}
          openDirectory={openFile ? undefined : openDirectory} onNavigate={onNavigate}>
          {label}
        </MarkdownLink>
      );
    },
  };
  return (
    <div className="task-markdown prose prose-sm flow-root min-w-0 max-w-none break-words leading-[1.7] text-foreground/95 dark:prose-invert [&_li]:my-1.5 [&_ol]:my-2 [&_p]:my-2 [&_p]:whitespace-pre-line [&_ul]:my-2">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={markdownUrlTransform} skipHtml disallowedElements={['img']}>
        {children}
      </ReactMarkdown>
    </div>
  );
});
