import React, { memo, useContext, useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { Nodes, Root } from 'mdast';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { useTranslation } from 'react-i18next';
import { Link, useInRouterContext, useNavigate } from 'react-router-dom';

import { HtmlSandboxFrame, MermaidDiagram, SvgDiagram } from '@/modules/code-editor';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { MarkdownImage } from '@/modules/chat/transcript/MarkdownImage';
import { normalizeInlineCodeFences } from '@/modules/chat/utils/chatFormatting';
import { normalizeLatexDelimiters } from '@/modules/chat/utils/latexDelimiters';
import { MarkdownDiff } from '@/shared/ui';
import { copyTextToClipboard, isDiffFence, remarkDiagramFences } from '@/shared/utils';
import { SyntaxHighlighter } from '@/shared/syntaxHighlighter';
import { usePaletteOps } from '@/modules/command-palette';
import { buildSyntaxTheme } from '@/modules/chat/utils/syntaxHighlightTheme';
import type { PrismStyleSheet } from '@/modules/chat/utils/syntaxHighlightTheme';
import { isQuoteAttribution, parseQuoteSourceHref } from '@/modules/chat/utils/quoteReply';
import type { QuoteReference } from '@/shared/types';

type MarkdownProps = {
  children: React.ReactNode;
  className?: string;
  /** Render single newlines as hard line breaks (for user-typed messages). */
  breaks?: boolean;
  /**
   * Makes each blockquote a link to the reply it quotes. Given only for the
   * user's own turns, where a blockquote is a quote they took from the
   * transcript; a blockquote the model wrote has no source to go to.
   */
  onQuoteClick?: (reference: QuoteReference) => void;
};

/** Marks a link to a session, carrying the id of the session it names. */
const QUOTE_SOURCE_SESSION_ATTRIBUTE = 'data-quote-source-session';

/**
 * What inside a quote answers a click or a key press itself — a code block's
 * Copy button, a link — and so must not also open the quote's source.
 */
const NESTED_CONTROL_SELECTOR = 'a, button, input, select, textarea, summary, [role="button"]';

// The text of a rendered node with its line structure kept: `textContent`
// alone would run the lines of a quote together at every <br>.
const readRenderedText = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }
  if (node.nodeName === 'BR') {
    return '\n';
  }
  return Array.from(node.childNodes, readRenderedText).join('');
};

// The link in a quote's attribution line, or null for a quote with none. The
// attribution is the quote's last block and holds that link alone; a
// session link anywhere else came with the quoted text (the markdown of one,
// selected from a code block) and says nothing about where the quote is from.
const findAttributionLink = (blockquote: HTMLElement): Element | null => {
  const lastBlock = blockquote.lastElementChild;
  const link = lastBlock?.childElementCount === 1 ? lastBlock.firstElementChild : null;
  if (!lastBlock || !link?.hasAttribute(QUOTE_SOURCE_SESSION_ATTRIBUTE)) {
    return null;
  }
  return isQuoteAttribution(lastBlock.textContent ?? '', link.textContent ?? '') ? link : null;
};

// What a rendered quote quotes, and from where. The attribution line names the
// source session but is not itself something the agent said, so the block
// holding it is left out of the quoted text.
const readQuoteReference = (blockquote: HTMLElement): QuoteReference => {
  const sourceLink = findAttributionLink(blockquote);
  const attributionBlock = sourceLink?.parentElement ?? null;

  // One line per rendered line: a <br> is followed by the source's own
  // newline as text, which would otherwise count as a second break.
  const quote = Array.from(blockquote.children)
    .filter((block) => block !== attributionBlock)
    .flatMap((block) => readRenderedText(block).split('\n'))
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');

  return {
    quote,
    sessionId: sourceLink?.getAttribute(QUOTE_SOURCE_SESSION_ATTRIBUTE) ?? null,
  };
};

// Links to the wider web (or in-page anchors) keep normal browser navigation;
// everything else is treated as a workspace file reference.
const isExternalHref = (href?: string): boolean =>
  !!href && (/^(https?:|mailto:|tel:|data:)/i.test(href) || href.startsWith('#'));

// CloudCLI's own client-side routes (see src/App.tsx). These start with `/`
// and would otherwise be mistaken for absolute filesystem paths.
const APP_ROUTE_PATTERN = /^\/(?:(?:roz|assistant)(?:[/?#].*)?|(?:workspace|schedules)?(?:[?#].*)?|session\/[^/?#]+(?:[?#].*)?)$/;
const isAppRouteHref = (href?: string): href is string => Boolean(href && APP_ROUTE_PATTERN.test(href));

// Navigates to CloudCLI in-app routes via React Router when mounted inside a
// Router, falling back to a plain anchor in standalone/unit-test renders.
function AppRouteLink({ href, children }: { href: string; children?: React.ReactNode }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return (
      <Link to={href} className="text-blue-600 hover:underline dark:text-blue-400">
        {children}
      </Link>
    );
  }
  return (
    <a href={href} className="text-blue-600 hover:underline dark:text-blue-400">
      {children}
    </a>
  );
}

// Match trailing `:line`, `:line:col`, or GitHub-style `#L10` / `#L10-L20`
// (with optional column `C\d+`) so the editor can open the target line.
const LINE_SUFFIX_PATTERN = /(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L\d+(?:C\d+)?)?)$/i;

// Read the trailing line suffix so the editor can reveal it.
// Both this and stripLineSuffix are anchored at the end, so callers pass an
// already-trimmed reference.
const lineFromRef = (value: string): number | null => {
  const match = value.match(LINE_SUFFIX_PATTERN);
  const line = match?.[1] ?? match?.[2];
  return line ? Number(line) : null;
};

// Strip a trailing `:line` / `:line:col` or `#L10` / `#L10-L20` suffix.
const stripLineSuffix = (value: string): string => value.replace(LINE_SUFFIX_PATTERN, '');

// Convert a `file://` URI into a filesystem path the editor API accepts.
const stripFileScheme = (value: string): string => {
  if (!/^file:\/\//i.test(value)) {
    return value;
  }
  const withoutScheme = value.replace(/^file:\/\/(?:localhost)?/i, '');
  // Standard Windows file URIs carry a leading slash (`file:///C:/...`).
  return /^\/[a-z]:[\\/]/i.test(withoutScheme) ? withoutScheme.slice(1) : withoutScheme;
};

// react-markdown's defaultUrlTransform strips any URI whose scheme is not
// http(s)/mailto/tel/irc(s)/xmpp — which drops `file://...` links (and
// root-level `filename.ext:12` refs, where the filename before `:` looks like
// a scheme). Preserve local file references while keeping dangerous schemes
// like `javascript:` or `vbscript:` blocked.
const markdownUrlTransform = (url: string): string => {
  const safe = defaultUrlTransform(url);
  if (safe) {
    return safe;
  }
  const trimmed = url.trim();
  if (
    /^file:\/\//i.test(trimmed)
    || /^[a-z]:[\\/]/i.test(trimmed)
    || /^[^:/?#\s]+\.[a-z0-9]+:\d+(?::\d+)?$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return '';
};

// Markdown hrefs are URLs, while the editor needs a filesystem path. Decode
// once at this boundary; repeated decoding would rename literal `%20` files.
const decodeFileHref = (value: string): string => {
  // Match one UTF-8 character at a time so a literal percent or an invalid
  // byte sequence cannot prevent valid escapes elsewhere from decoding.
  return value.replace(
    /%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/gi,
    (encodedCharacter) => {
      try {
        return decodeURIComponent(encodedCharacter);
      } catch {
        // Preserve invalid UTF-8 (including overlong or surrogate encodings).
        return encodedCharacter;
      }
    },
  );
};

// A usable file path contains a separator or a filename with an extension.
const looksLikeFilePath = (value?: string): value is string => {
  if (!value) {
    return false;
  }
  const cleaned = stripLineSuffix(stripFileScheme(value.trim()));
  if (!cleaned || cleaned === '#') {
    return false;
  }
  return /[\\/]/.test(cleaned) || /\.[a-z0-9]+$/i.test(cleaned);
};

// Extract plain text from link children so a reference rendered only as link
// text (e.g. `[src/foo.ts]()` with an empty href) can still be opened.
const childrenToText = (children: React.ReactNode): string => {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(childrenToText).join('');
  }
  if (React.isValidElement(children)) {
    return childrenToText((children.props as { children?: React.ReactNode }).children);
  }
  return '';
};

// The only delimiter `remark-math` recognizes with `singleDollarTextMath` off.
// `\(…\)` and `\[…\]` are already rewritten to `$$` by normalizeLatexDelimiters,
// so this one probe covers both notations.
const MATH_DELIMITER = /\$\$/;

const EMPTY_PLUGINS: never[] = [];

// Only parser-recognized, attribute-free HTML breaks inside table cells are safe
// to promote. Text, escaped tags and code nodes keep react-markdown's defaults.
const remarkTableBreaks = () => (tree: Root) => {
  const visit = (node: Nodes, inTableCell = false) => {
    if (!('children' in node)) return;
    const insideCell = inTableCell || node.type === 'tableCell';
    node.children.forEach((child, index) => {
      if (insideCell && child.type === 'html' && /^<br\s*\/?>$/i.test(child.value)) {
        node.children[index] = { type: 'break' };
      } else {
        visit(child, insideCell);
      }
    });
  };
  visit(tree);
};

type SourceLinkedQuoteProps = {
  children?: React.ReactNode;
  onQuoteClick: (reference: QuoteReference) => void;
};

// A task link either immediately precedes the quote, or starts a draft to
// which the quote was appended. Do not inherit it across another quote.
function taskQuoteDestination(quote: HTMLElement): string | null {
  const prefixes = [quote.previousElementSibling];
  if (!quote.matches('blockquote ~ blockquote')) {
    prefixes.push(quote.parentElement?.firstElementChild ?? null);
  }
  for (const prefix of prefixes) {
    const link = prefix?.firstChild;
    if (!prefix?.matches('[data-quote-paragraph]') || !(link instanceof HTMLAnchorElement)) continue;
    const match = /^\/(roz|assistant)#\1-event-(\d+)$/.exec(link.getAttribute('href') ?? '');
    if (match) return `/roz#roz-event-${match[2]}`;
  }
  return null;
}

function UserQuote(props: SourceLinkedQuoteProps) {
  return useInRouterContext() ? <RoutedQuote {...props} /> : <SourceLinkedQuote {...props} />;
}

function RoutedQuote(props: SourceLinkedQuoteProps) {
  const navigate = useNavigate();
  return <SourceLinkedQuote {...props} navigate={navigate} />;
}

// A blockquote in one of the user's own turns: a quote taken from the
// transcript, which leads back to the reply it came from when activated.
const SourceLinkedQuote = ({ children, onQuoteClick, navigate }: SourceLinkedQuoteProps & {
  navigate?: ReturnType<typeof useNavigate>;
}) => {
  const { t } = useTranslation('chat');

  const openQuoteSource = (
    event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>,
  ) => {
    // A quote inside a quote: the innermost one is the one clicked.
    event.stopPropagation();
    const quoteElement = event.currentTarget;
    const control = event.target instanceof Element ? event.target.closest(NESTED_CONTROL_SELECTOR) : null;
    // A control inside the quote keeps its own behaviour and nothing more: a
    // code block's Copy button copies without also leaving for the source.
    // Session links are the exception; in a quote they all lead to its source.
    if (control && quoteElement.contains(control) && !control.hasAttribute(QUOTE_SOURCE_SESSION_ATTRIBUTE)) {
      return;
    }
    // Dragging over the quote to select some of it ends in a click too.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && quoteElement.contains(selection.anchorNode)) {
      return;
    }
    event.preventDefault();
    const reference = readQuoteReference(quoteElement);
    const destination = !reference.sessionId && taskQuoteDestination(quoteElement);
    if (navigate && destination) {
      navigate(destination, { state: { rozQuote: reference.quote } });
      return;
    }
    onQuoteClick(reference);
  };

  return (
    <blockquote
      role="link"
      tabIndex={0}
      title={t('quote.goToSource')}
      // Not `cursor-pointer`: on small screens the app makes everything with
      // that class unselectable, and the text of a quote is still text to copy.
      className="my-3 border-l-2 border-primary/50 pl-4 italic text-muted-foreground transition-colors [cursor:pointer] hover:border-primary hover:text-foreground focus-visible:border-primary focus-visible:text-foreground focus-visible:outline-none"
      onClick={openQuoteSource}
      onKeyDown={(event) => {
        // Only for the quote itself: a key pressed on a button or a link
        // inside it is that control's to act on.
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          openQuoteSource(event);
        }
      }}
    >
      {children}
    </blockquote>
  );
};

type CodeBlockProps = {
  node?: any;
  className?: string;
  children?: React.ReactNode;
  /** Set by the custom `pre` renderer: this code element is a fenced/indented block. */
  forceBlock?: boolean;
};

// `node` is destructured out so react-markdown's hast node never reaches the DOM.
const CodeBlock = ({ node: _node, className, children, forceBlock, ...props }: CodeBlockProps) => {
  const { t } = useTranslation('chat');
  const isExporting = useIsExportingTranscript();
  const [copied, setCopied] = useState(false);
  // Fenced blocks carry a trailing newline in the tree; trim it so the
  // highlighter doesn't render an empty final line.
  const raw = (Array.isArray(children) ? children.join('') : String(children ?? '')).replace(/\n$/, '');
  // react-markdown v9+ dropped the `inline` prop: block code is whatever the
  // `pre` renderer hands us (forceBlock). Multiline is kept as a safety net.
  const shouldInline = !forceBlock && !/[\r\n]/.test(raw);

  if (shouldInline) {
    return (
      <code
        className={`markdown-inline-code ${className || ''}`}
        {...props}
      >
        {children}
      </code>
    );
  }

  const match = /\blanguage-([\w-]+)/i.exec(className || '');
  const language = match ? match[1].toLowerCase() : 'text';
  const languageLabel = language.charAt(0).toUpperCase() + language.slice(1);

  if ((language === 'html' || language === 'htm') && /[\r\n]/.test(raw)) {
    return <HtmlSandboxFrame code={raw} fence={syntaxTheme} />;
  }

  if (language === 'mermaid' || language === 'svg') {
    // Static HTML cannot retain object URLs or wait for Mermaid's lazy import.
    if (isExporting) return <pre>{raw}</pre>;
    return language === 'svg' ? <SvgDiagram code={raw} /> : <MermaidDiagram code={raw} />;
  }

  return (
    <div className="group my-3 overflow-hidden rounded-xl border border-border bg-muted/50 shadow-sm dark:bg-zinc-900">
      {/* Label row shares the block's background — no divider, ChatGPT-style */}
      <div className="flex items-center justify-between px-4 pt-2">
        <span className="select-none text-xs text-muted-foreground">{languageLabel}</span>
        <button
          type="button"
          onClick={() =>
            copyTextToClipboard(raw).then((success) => {
              if (success) {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }
            })
          }
          className={`rounded-md p-1 transition-opacity focus-visible:opacity-100 ${copied
            ? 'text-green-600 opacity-100 dark:text-green-500'
            : 'text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100'
            }`}
          title={copied ? t('codeBlock.copied') : t('codeBlock.copyCode')}
          aria-label={copied ? t('codeBlock.copied') : t('codeBlock.copyCode')}
        >
          {copied ? (
            <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
          ) : (
            <svg
              className="h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"></path>
            </svg>
          )}
        </button>
      </div>

      {isDiffFence(className) ? (
        <MarkdownDiff text={raw} className="m-0 bg-transparent" />
      ) : (
        <SyntaxHighlighter
          language={language}
          style={syntaxTheme.style}
          customStyle={{
            margin: 0,
            borderRadius: 0,
            whiteSpace: 'pre',
            overflowX: 'auto',
            fontSize: '0.8125rem',
            lineHeight: 1.6,
            padding: '0.5rem 1rem 1rem',
            // The container owns the background so the label row and code read as one panel.
            background: 'transparent',
          }}
          codeTagProps={{
            style: {
              fontFamily:
                'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
              background: 'transparent',
            },
          }}
        >
          {raw}
        </SyntaxHighlighter>
      )}
    </div>
  );
};

/**
 * One style object for both themes: switching between the two Prism objects
 * re-tokenized every mounted code block, so the theme-dependent values are CSS
 * variables and the toggle is a style recalculation instead.
 */
const syntaxTheme = buildSyntaxTheme(oneLight as PrismStyleSheet, oneDark as PrismStyleSheet);

// The `:root`/`.dark` declarations backing syntaxTheme.style. Injected once
// because the values are derived from the Prism theme objects at runtime and so
// cannot live in index.css. ThemeContext toggles `.dark` on <html>, which is
// what repaints the tokens.
const SYNTAX_THEME_STYLE_ELEMENT_ID = 'cc-syntax-theme';
if (!document.getElementById(SYNTAX_THEME_STYLE_ELEMENT_ID)) {
  const styleElement = document.createElement('style');
  styleElement.id = SYNTAX_THEME_STYLE_ELEMENT_ID;
  styleElement.textContent = syntaxTheme.css;
  document.head.appendChild(styleElement);
}

type MarkdownTableCellProps = {
  children?: React.ReactNode;
  align?: 'left' | 'center' | 'right';
  style?: React.CSSProperties;
};

const markdownComponents = {
  code: CodeBlock,
  // Workspace image paths are fetched through the authenticated files route;
  // a bare <img src> would resolve against the web origin and 404.
  img: MarkdownImage,
  // Fenced/indented code arrives as <pre><code>. Re-render the child CodeBlock
  // with `forceBlock` so it always gets the block treatment (react-markdown v9+
  // no longer passes an `inline` flag), and skip the outer <pre> so Tailwind
  // Typography doesn't wrap the highlighter in a second dark shell.
  pre: ({ children }: { children?: React.ReactNode }) => {
    const child = Array.isArray(children) ? children.find(React.isValidElement) : children;
    if (React.isValidElement(child) && child.type === CodeBlock) {
      return <CodeBlock {...(child.props as CodeBlockProps)} forceBlock />;
    }
    return <>{children}</>;
  },
  blockquote: ({ children }: { children?: React.ReactNode }) => (
    <blockquote className="my-3 border-l-2 border-primary/50 pl-4 italic text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-t border-border" />,
  p: ({ children }: { children?: React.ReactNode }) => <div data-quote-paragraph className="mb-2 last:mb-0">{children}</div>,
  ul: ({ children }: { children?: React.ReactNode }) => (
    <ul className="mb-2 list-outside list-disc space-y-1 pl-5 marker:text-current last:mb-0">{children}</ul>
  ),
  ol: ({ children }: { children?: React.ReactNode }) => (
    <ol className="mb-2 list-outside list-decimal space-y-1 pl-5 marker:text-current last:mb-0">{children}</ol>
  ),
  li: ({ children }: { children?: React.ReactNode }) => <li className="[&>div:last-child]:mb-0 [&>div]:mb-1">{children}</li>,
  table: ({ children }: { children?: React.ReactNode }) => (
    <div className="my-3 min-w-0 max-w-full overflow-x-auto rounded-lg border border-border">
      {/* Keep content-based column sizing; readable cell minimums overflow only this wrapper. */}
      <table className="my-0 w-full table-auto border-collapse text-sm [&_code]:[overflow-wrap:anywhere]">{children}</table>
    </div>
  ),
  thead: ({ children }: { children?: React.ReactNode }) => <thead className="bg-muted/60">{children}</thead>,
  tr: ({ children }: { children?: React.ReactNode }) => (
    <tr className="[&:last-child>td]:border-b-0">{children}</tr>
  ),
  th: ({ children, align, style }: MarkdownTableCellProps) => (
    <th style={{ ...style, textAlign: align || style?.textAlign }} className="min-w-32 border-b border-border px-3 py-2 text-left font-semibold text-foreground [overflow-wrap:anywhere]">{children}</th>
  ),
  td: ({ children, align, style }: MarkdownTableCellProps) => (
    <td style={{ ...style, textAlign: align || style?.textAlign }} className="min-w-32 border-b border-border/60 px-3 py-2 align-top [overflow-wrap:anywhere]">{children}</td>
  ),
};

/**
 * Used by chat's MessageComponent, ToolErrorDisplay and MarkdownContent to
 * render model-authored markdown with this module's shared prose styling,
 * code highlighting and table rules.
 */
function MarkdownBodyRenderer({ children, breaks = false, onQuoteClick }: Omit<MarkdownProps, 'className'>) {
  const content = useMemo(
    // The LaTeX pass runs second because it reads the code spans the fence pass
    // normalizes, and must leave the LaTeX inside them literal.
    () => normalizeLatexDelimiters(normalizeInlineCodeFences(String(children ?? ''))),
    [children],
  );
  // Math support costs a remark tree pass plus a full KaTeX walk on every
  // render, and almost no assistant message contains math. Only wire the two
  // plugins up when the text has a delimiter they could act on.
  const hasMath = useMemo(() => MATH_DELIMITER.test(content), [content]);
  const remarkPlugins = useMemo(
    () => {
      const plugins: unknown[] = [remarkGfm, remarkDiagramFences, remarkTableBreaks];
      if (hasMath) {
        plugins.push([remarkMath, { singleDollarTextMath: false }]);
      }
      if (breaks) {
        plugins.push(remarkBreaks);
      }
      return plugins as any;
    },
    [breaks, hasMath],
  );
  const rehypePlugins = useMemo(() => (hasMath ? [rehypeKatex] : EMPTY_PLUGINS), [hasMath]);
  const { openFileInEditor, openDirectory } = usePaletteOps();
  const { openFile } = useContext(MarkdownWorkspaceContext);

  const components = useMemo(
    () => ({
      ...markdownComponents,
      ...(onQuoteClick ? {
        blockquote: ({ children: quoteChildren }: { children?: React.ReactNode }) => (
          <UserQuote onQuoteClick={onQuoteClick}>{quoteChildren}</UserQuote>
        ),
      } : {}),
      a: ({ href, children: linkChildren }: { href?: string; children?: React.ReactNode }) => {
        // A quote's attribution link names a session, not a file. Checked
        // first because `/session/<id>` would otherwise pass for an app route
        // or a filesystem path.
        const quoteSourceSessionId = onQuoteClick ? parseQuoteSourceHref(href) : null;
        if (onQuoteClick && quoteSourceSessionId) {
          return (
            <a
              href={href}
              {...{ [QUOTE_SOURCE_SESSION_ATTRIBUTE]: quoteSourceSessionId }}
              className="cursor-pointer text-blue-600 hover:underline dark:text-blue-400"
              onClick={(event) => {
                event.preventDefault();
                // Inside a quote the click carries on up to the blockquote,
                // which opens the session at the quoted reply. On its own
                // there is no reply to find, only the session to open.
                if (!event.currentTarget.closest('blockquote')) {
                  onQuoteClick({ quote: '', sessionId: quoteSourceSessionId });
                }
              }}
            >
              {linkChildren}
            </a>
          );
        }

        if (isAppRouteHref(href)) {
          return <AppRouteLink href={href}>{linkChildren}</AppRouteLink>;
        }

        // Prefer the href when it is a real path; otherwise fall back to the
        // link text, since models often emit `[src/foo.ts]()` with an empty href.
        const linkText = childrenToText(linkChildren);
        // Classify a decoded copy, retaining the original for line metadata.
        const fileRef = looksLikeFilePath(href && decodeFileHref(href))
          ? href
          : looksLikeFilePath(linkText) ? linkText : undefined;

        if (fileRef && !isExternalHref(href)) {
          // Normalized once for every branch below: the href arrives
          // trimmed from the parser, but the link-text fallback keeps a
          // trailing space (``[`src/foo.ts:12` ]()``), and that space
          // defeats the `$`-anchored suffix strip.
          const reference = fileRef.trim();
          // Strip line metadata and `file://` before decoding so an
          // encoded colon or `#` in a filename is not mistaken for line
          // metadata. Link text is already literal text and must not be
          // URL-decoded.
          const path = stripFileScheme(stripLineSuffix(reference));
          const filePath = href === fileRef ? decodeFileHref(path) : path;
          // The task's directories do not belong to the main project's file tree.
          if (openFile && filePath.endsWith('/')) return <span>{linkChildren}</span>;
          return (
            <a
              href={href || fileRef}
              className="cursor-pointer text-blue-600 hover:underline dark:text-blue-400"
              onClick={(event) => {
                event.preventDefault();
                if (filePath.endsWith('/')) {
                  openDirectory(filePath);
                  return;
                }
                (openFile ?? openFileInEditor)(filePath, lineFromRef(reference));
              }}
            >
              {linkChildren}
            </a>
          );
        }

        return (
          <a
            href={href}
            className="text-blue-600 hover:underline dark:text-blue-400"
            target="_blank"
            rel="noopener noreferrer"
          >
            {linkChildren}
          </a>
        );
      },
    }),
    [openFile, openFileInEditor, openDirectory, onQuoteClick],
  );

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={markdownUrlTransform}
      components={components as any}
    >
      {content}
    </ReactMarkdown>
  );
}

/**
 * Markdown blocks without the prose wrapper. Used by StreamingMarkdown so a
 * streamed reply's settled and pending halves render as siblings inside ONE
 * prose container — Tailwind Typography's `> :first-child`/`> :last-child`
 * margin rules are per-container, so two containers would zero the gap at the
 * seam and make it pop back when the boundary moves.
 *
 * Memoized so a re-render does not re-run remark, rehype, KaTeX and Prism over
 * text that has not changed.
 */
export const MarkdownBody = memo(MarkdownBodyRenderer);

/** Markdown in its own prose container. The form every non-streaming caller uses. */
export const Markdown = memo(function Markdown({ children, className, breaks, onQuoteClick }: MarkdownProps) {
  return (
    <div className={className}>
      <MarkdownBody breaks={breaks} onQuoteClick={onQuoteClick}>{children}</MarkdownBody>
    </div>
  );
});
