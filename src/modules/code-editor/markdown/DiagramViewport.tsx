import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, Code2, Copy, Image as ImageIcon, Maximize2, Minus, Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { copyTextToClipboard } from '@/shared/utils';

const FIT = { scale: 1, x: 0, y: 0 };

function Action({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:min-w-8 [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

function ExpandedDiagram({ children, close }: { children: ReactNode; close: () => void }) {
  const { t } = useTranslation('codeEditor');
  // The untransformed canvas always fits the dialog, including after resize.
  const [view, setView] = useState(FIT);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);

  function zoom(factor: number, x = 0, y = 0) {
    setView(previous => {
      const scale = Math.min(16, Math.max(0.25, previous.scale * factor));
      const ratio = scale / previous.scale;
      return { scale, x: x + (previous.x - x) * ratio, y: y + (previous.y - y) * ratio };
    });
  }

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    // React wheel handlers are passive. Suppress page zoom only on this canvas.
    function onWheel(event: WheelEvent) {
      event.preventDefault();
      if (!event.deltaY) return;
      const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
      zoom(event.deltaY < 0 ? 1.25 : 0.8,
        event.clientX - bounds.left - bounds.width / 2,
        event.clientY - bounds.top - bounds.height / 2);
    }
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <>
      <div className="flex items-center justify-end gap-1 border-b border-border bg-card p-2">
        <Action label={t('diagram.zoomOut')} onClick={() => zoom(0.8)}><Minus /></Action>
        <Action label={t('diagram.fit')} onClick={() => setView(FIT)}>
          <span className="w-12 tabular-nums">{Math.round(view.scale * 100)}%</span>
        </Action>
        <Action label={t('diagram.zoomIn')} onClick={() => zoom(1.25)}><Plus /></Action>
        <Action label={t('actions.close')} onClick={close}><X /></Action>
      </div>
      <div
        ref={canvas}
        className="min-h-0 flex-1 cursor-grab touch-none select-none overflow-hidden p-4 active:cursor-grabbing"
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start && start.id === event.pointerId) {
            setView({ ...view, x: event.clientX - start.x, y: event.clientY - start.y });
          }
        }}
        onLostPointerCapture={() => { drag.current = null; }}
      >
        <div
          className="pointer-events-none h-full w-full [&>div>svg]:!h-full [&>div>svg]:!w-full [&>div>svg]:!max-w-none [&>img]:h-full [&>img]:w-full"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        >
          {children}
        </div>
      </div>
    </>
  );
}

type DiagramViewportProps = {
  code: string;
  children: ReactNode;
  light?: boolean;
};

function DiagramSource({ code }: { code: string }) {
  return (
    <pre className="m-0 select-text overflow-x-auto bg-muted/50 p-4 font-mono text-[0.8125rem] leading-relaxed text-foreground">
      {code}
    </pre>
  );
}

/** Shared by code-editor's Mermaid and SVG renderers, also shown in chat. */
export default function DiagramViewport(props: DiagramViewportProps) {
  // Discard the portal and its view state if a new render fails or is still loading.
  return (
    <div className="not-prose my-3 overflow-hidden rounded-xl border border-border">
      {props.children ? <InteractiveDiagram {...props} /> : <DiagramSource code={props.code} />}
    </div>
  );
}

function InteractiveDiagram({ code, children, light }: DiagramViewportProps) {
  const { t } = useTranslation('codeEditor');
  // Source and fullscreen are independent: closing returns to the previous tab.
  const [source, setSource] = useState(false);
  // Reserve the inline height while moving the diagram (and its unique SVG ids) to the portal.
  const [reservedHeight, setReservedHeight] = useState<number | null>(null);
  const inline = useRef<HTMLDivElement>(null);
  // Show feedback only after the clipboard write succeeds.
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const background = light ? 'bg-white' : 'bg-white dark:bg-zinc-900';
  const close = () => setReservedHeight(null);

  return (
    <>
      <div data-quote-ignore="true" className="flex items-center justify-end gap-1 border-b border-border bg-card p-1">
        <Action label={source ? t('diagram.chart') : t('diagram.source')} onClick={() => setSource(!source)}>
          {source ? <ImageIcon /> : <Code2 />}
          {source ? t('diagram.chart') : t('diagram.source')}
        </Action>
        <Action label={copied ? t('diagram.copied') : t('diagram.copy')} onClick={async () => {
          setCopied(await copyTextToClipboard(code));
        }}>
          {copied ? <Check className="text-green-600 dark:text-green-400" /> : <Copy />}
        </Action>
        <Action label={t('actions.fullscreen')} onClick={() => setReservedHeight(inline.current?.offsetHeight ?? 0)}>
          <Maximize2 />
        </Action>
      </div>
      <div ref={inline} style={{ height: reservedHeight ?? undefined }}>
        {source ? <DiagramSource code={code} /> : reservedHeight === null && (
          <div data-quote-ignore="true" className={`flex select-none justify-center overflow-x-auto p-4 ${background}`}>
            {children}
          </div>
        )}
      </div>
      <Dialog open={reservedHeight !== null} onOpenChange={close}>
        <DialogContent
          aria-label={t('diagram.chart')}
          data-quote-ignore="true"
          wrapperClassName="z-[10050]"
          className={`flex h-[94dvh] w-[96vw] max-w-none flex-col overflow-hidden ${background}`}
        >
          <ExpandedDiagram close={close}>{children}</ExpandedDiagram>
        </DialogContent>
      </Dialog>
    </>
  );
}
