import { useState } from 'react';
import type { ComponentProps } from 'react';
import { oneDark as prismOneDark, oneLight as prismOneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';

import { copyTextToClipboard } from '@/shared/utils';
import { SyntaxHighlighter } from '@/shared/syntaxHighlighter';
import { useTheme } from '@/shared/context/ThemeContext';
import HtmlSandboxFrame from '@/modules/code-editor/markdown/HtmlSandboxFrame';
import SvgDiagram from '@/modules/code-editor/markdown/SvgDiagram';
import MermaidDiagram from '@/modules/code-editor/markdown/MermaidDiagram';

type MarkdownCodeBlockProps = {
  inline?: boolean;
  node?: unknown;
} & ComponentProps<'code'>;

/** Used by MarkdownPreview inside the code-editor module to render fenced code blocks with syntax highlighting, copy support and diagrams. */
export default function MarkdownCodeBlock({
  inline,
  className,
  children,
  node: _node,
  ...props
}: MarkdownCodeBlockProps) {
  const { isDarkMode } = useTheme();
  const [copied, setCopied] = useState(false);
  const rawContent = Array.isArray(children) ? children.join('') : String(children ?? '');
  const looksMultiline = /[\r\n]/.test(rawContent);
  const language = /\blanguage-([\w-]+)/i.exec(className || '')?.[1].toLowerCase() ?? 'text';
  const code = rawContent.replace(/\n$/, '');
  if (!inline && (language === 'html' || language === 'htm') && /[\r\n]/.test(code)) {
    return <HtmlSandboxFrame code={code} fence={{ style: isDarkMode ? prismOneDark : prismOneLight }} />;
  }
  if (!inline && (language === 'mermaid' || language === 'svg')) {
    return language === 'svg' ? <SvgDiagram code={code} /> : <MermaidDiagram code={code} />;
  }
  const shouldRenderInline = inline || !looksMultiline;

  if (shouldRenderInline) {
    return (
      <code
        className={`whitespace-pre-wrap break-words rounded-md border border-gray-200 bg-gray-100 px-1.5 py-0.5 font-mono text-[0.9em] text-gray-900 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-100 ${className || ''}`}
        {...props}
      >
        {children}
      </code>
    );
  }

  return (
    <div className="group relative my-2">
      {language !== 'text' && (
        <div className="absolute left-3 top-2 z-10 text-xs font-medium uppercase text-gray-400">{language}</div>
      )}

      <button
        type="button"
        onClick={() =>
          copyTextToClipboard(rawContent).then((success) => {
            if (success) {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }
          })}
        className="absolute right-2 top-2 z-10 rounded-md border border-border bg-card/90 px-2 py-1 text-xs text-foreground/80 opacity-0 transition-opacity hover:bg-muted group-hover:opacity-100"
      >
        {copied ? 'Copied!' : 'Copy'}
      </button>

      <SyntaxHighlighter
        language={language}
        style={isDarkMode ? prismOneDark : prismOneLight}
        customStyle={{
          margin: 0,
          borderRadius: '0.75rem',
          fontSize: '0.875rem',
          padding: language !== 'text' ? '2rem 1rem 1rem 1rem' : '1rem',
          ...(isDarkMode ? {} : { background: 'hsl(var(--muted))' }),
        }}
        codeTagProps={{ style: isDarkMode ? {} : { background: 'transparent' } }}
      >
        {rawContent}
      </SyntaxHighlighter>
    </div>
  );
}
