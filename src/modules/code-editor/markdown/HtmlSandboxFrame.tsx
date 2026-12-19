import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Check, Code2, Copy, Eye, Maximize2, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { HTML_PREVIEW_SANDBOX } from '@/shared/constants';
import { useIsExportingTranscript } from '@/shared/context/TranscriptRenderContext';
import { SyntaxHighlighter } from '@/shared/syntaxHighlighter';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { copyTextToClipboard } from '@/shared/utils';

type HtmlSandboxFrameProps = {
  code: string;
  // Fences start at highlighted source. The file editor owns its own source view and controls.
  fence?: { style: Record<string, CSSProperties> };
};

/** Used by code-editor and chat to preview a single HTML document only on request. */
export default function HtmlSandboxFrame({ code, fence }: HtmlSandboxFrameProps) {
  const exporting = useIsExportingTranscript();
  if (exporting) return <pre>{code}</pre>;

  // Never carry a user's preview permission over to new streamed or edited source.
  return fence ? (
    <HtmlFence key={code} code={code} fence={fence} />
  ) : (
    <div data-quote-ignore="true" className="h-full bg-white"><SandboxDocument code={code} /></div>
  );
}

// Key events inside an opaque iframe cannot bubble to Dialog. Relay only Escape,
// without changing the document's doctype, inline preview or copied source.
const ESCAPE_RELAY = `<script>addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented) parent.postMessage('html-preview:escape', '*');
});</script>`;

function SandboxDocument({ code, onEscape }: { code: string; onEscape?: () => void }) {
  const { t } = useTranslation('codeEditor');
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!onEscape) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.source && event.source === frame.current?.contentWindow && event.data === 'html-preview:escape') {
        onEscape();
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onEscape]);

  return (
    <iframe
      ref={frame}
      title={t('html.preview')}
      sandbox={HTML_PREVIEW_SANDBOX}
      referrerPolicy="no-referrer"
      className="block h-full w-full border-0 bg-white"
      srcDoc={onEscape ? code + ESCAPE_RELAY : code}
    />
  );
}

function Action({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="inline-flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:min-w-8 [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

function HtmlFence({ code, fence }: Required<HtmlSandboxFrameProps>) {
  const { t } = useTranslation('codeEditor');
  // Only one live document may exist, even while the fullscreen portal is open.
  const [mode, setMode] = useState<'source' | 'inline' | 'fullscreen'>('source');
  // Recreate the browsing context on refresh, even if the source is unchanged.
  const [reloadKey, setReloadKey] = useState(0);
  // Briefly confirm a successful clipboard write.
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const fullscreen = mode === 'fullscreen';
  const source = mode === 'source';
  const toggle = source ? t('html.preview') : t('diagram.source');
  const toolbar = (
    <div data-quote-ignore="true" className="flex shrink-0 items-center justify-end gap-1 border-b border-border bg-card p-1 text-foreground">
      <span className="mr-auto truncate pl-2 text-xs text-muted-foreground">HTML</span>
      <Action label={toggle} onClick={() => setMode(source ? 'inline' : 'source')}>
        {source ? <Eye /> : <Code2 />}
        <span className="hidden sm:inline">{toggle}</span>
      </Action>
      {!source && (
        <Action label={t('html.refresh')} onClick={() => setReloadKey(key => key + 1)}><RefreshCw /></Action>
      )}
      {mode === 'inline' && (
        <Action label={t('actions.fullscreen')} onClick={() => setMode('fullscreen')}><Maximize2 /></Action>
      )}
      <Action label={copied ? t('diagram.copied') : t('diagram.copy')} onClick={async () => {
        setCopied(await copyTextToClipboard(code));
      }}>
        {copied ? <Check className="text-green-600 dark:text-green-400" /> : <Copy />}
      </Action>
      {fullscreen && (
        <Action label={t('actions.close')} onClick={() => setMode('inline')}><X /></Action>
      )}
    </div>
  );

  return (
    <div className="not-prose my-3 overflow-hidden rounded-xl border border-border" data-quote-ignore={source ? undefined : 'true'}>
      {!fullscreen && toolbar}
      {source ? (
        <SyntaxHighlighter language="markup" style={fence.style} customStyle={{ margin: 0, borderRadius: 0, fontSize: '0.8125rem' }}>
          {code}
        </SyntaxHighlighter>
      ) : (
        <div key={reloadKey} className="h-[420px] bg-white">{!fullscreen && <SandboxDocument code={code} />}</div>
      )}
      <Dialog open={fullscreen} onOpenChange={() => setMode('inline')}>
        <DialogContent
          aria-label={t('html.preview')}
          data-quote-ignore="true"
          wrapperClassName="z-[10050]"
          className="flex h-[94dvh] w-[96vw] max-w-none flex-col overflow-hidden"
        >
          {toolbar}
          <div key={reloadKey} className="min-h-0 flex-1 bg-white">
            <SandboxDocument code={code} onEscape={() => setMode('inline')} />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
