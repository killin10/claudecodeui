import type { MouseEvent, ReactNode } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';

import { markdownUrlTransform } from '@/shared/utils';

// Links to the wider web (or in-page anchors) keep normal browser navigation;
// everything else is treated as a workspace file reference.
const isExternalHref = (href?: string): boolean =>
  !!href && (/^(https?:|mailto:|ircs?:|xmpp:)/i.test(href) || href.startsWith('#'));

// CloudCLI's own client-side routes (see src/App.tsx). These start with `/`
// and would otherwise be mistaken for absolute filesystem paths.
const APP_ROUTE_PATTERN = /^\/(?:(?:roz|assistant)(?:[/?#].*)?|(?:workspace)?(?:[?#].*)?|session\/[^/?#]+(?:[?#].*)?)$/;

const LINK_CLASS = 'text-blue-600 hover:underline dark:text-blue-400';

type MarkdownLinkProps = {
  href?: string;
  children?: ReactNode;
  fallbackText?: string;
  openFile: (path: string, line: number | null) => void;
  openDirectory?: (path: string) => void;
  onNavigate?: () => void;
};

// A modified click opens another tab and should not dismiss the current reader.
function AppRouteLink({ href, children, onNavigate }: Pick<MarkdownLinkProps, 'children' | 'onNavigate'> & { href: string }) {
  const inRouter = useInRouterContext();
  function handleClick(event: MouseEvent) {
    if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      onNavigate?.();
    }
  }
  return inRouter
    ? <Link to={href} data-markdown-route={href} className={LINK_CLASS} onClick={handleClick}>{children}</Link>
    : <a href={href} className={LINK_CLASS}>{children}</a>;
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

/** Chat and Roz use this after markdownUrlTransform; only chat infers paths from link labels. */
export function MarkdownLink({ href, children, fallbackText, openFile, openDirectory, onNavigate }: MarkdownLinkProps) {
  if (href && APP_ROUTE_PATTERN.test(href)) {
    return <AppRouteLink href={href} onNavigate={onNavigate}>{children}</AppRouteLink>;
  }

  if (!isExternalHref(href)) {
    const fromHref = looksLikeFilePath(href && decodeFileHref(href));
    const reference = fromHref ? href : looksLikeFilePath(fallbackText) ? fallbackText.trim() : undefined;
    if (reference) {
      // Strip metadata before decoding: %23L10 is literal filename text, not a line.
      const path = stripFileScheme(stripLineSuffix(reference));
      const filePath = fromHref ? decodeFileHref(path) : path;
      const directory = filePath.endsWith('/');
      // A chat label is literal text, not a URL that already passed the transform.
      const destination = href || markdownUrlTransform(reference);
      if (!destination || (directory && !openDirectory)) return <span>{children}</span>;
      return (
        <a href={destination} className={LINK_CLASS} onClick={event => {
          event.preventDefault();
          onNavigate?.();
          if (directory) openDirectory?.(filePath);
          else openFile(filePath, lineFromRef(reference));
        }}>
          {children}
        </a>
      );
    }
  }

  // Preserve Chat's inert anchor for a missing destination. Roz rejects these before dispatch.
  return (
    <a href={href} className={LINK_CLASS} target="_blank" rel="noopener noreferrer"
      onClick={href ? undefined : event => event.preventDefault()}>
      {children}
    </a>
  );
}
