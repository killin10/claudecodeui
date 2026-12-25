import { Maximize, Maximize2, Minus, Move, Plus, Workflow, X } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';

type ViewerProps = { width: number; height: number; children: (dragging: boolean) => ReactNode };
const MAX_SCALE = 2.5;

function fit(view: HTMLElement, width: number, height: number) {
  return Math.min(MAX_SCALE, (view.clientWidth > 32 ? view.clientWidth - 32 : width) / width,
    (view.clientHeight > 32 ? view.clientHeight - 32 : height) / height);
}

function Canvas({ width, height, children, close }: ViewerProps & { close: () => void }) {
  const { t } = useTranslation('roz');
  const canvas = useRef<HTMLDivElement>(null);
  // Translation is in viewport pixels, independent of the board's current scale.
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  // Pointer capture keeps panning active beyond the viewport until release or cancellation.
  const [drag, setDrag] = useState<{ id: number; x: number; y: number }>();
  // Keep enough of the board on screen to recover it without resetting the zoom.
  const constrain = useCallback((x: number, y: number, scale: number) => {
    const el = canvas.current!;
    return { scale,
      x: Math.min(el.clientWidth - 72, Math.max(72 - width * scale, x)),
      y: Math.min(el.clientHeight - 72, Math.max(72 - height * scale, y)),
    };
  }, [width, height]);
  const center = useCallback((scale?: number) => {
    const el = canvas.current!;
    const next = scale ?? fit(el, width, height);
    setView({ x: (el.clientWidth - width * next) / 2, y: (el.clientHeight - height * next) / 2, scale: next });
  }, [width, height]);
  const zoom = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const el = canvas.current!;
    const rect = el.getBoundingClientRect();
    const x = clientX === undefined ? rect.width / 2 : clientX - rect.left;
    const y = clientY === undefined ? rect.height / 2 : clientY - rect.top;
    const min = Math.min(0.25, fit(el, width, height));
    setView(previous => {
      const scale = Math.min(MAX_SCALE, Math.max(min, previous.scale * factor));
      const ratio = scale / previous.scale;
      return constrain(x - (x - previous.x) * ratio, y - (y - previous.y) * ratio, scale);
    });
  }, [width, height, constrain]);
  useLayoutEffect(() => {
    const el = canvas.current!;
    center();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => center()) : null;
    resize?.observe(el);
    function wheel(event: WheelEvent) {
      if (event.target instanceof Element && event.target.closest('.roz-preview')) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode ? 16 : 1);
      zoom(Math.exp(-Math.max(-250, Math.min(250, delta)) / 600), event.clientX, event.clientY);
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      resize?.disconnect();
      el.removeEventListener('wheel', wheel);
    };
  }, [center, zoom]);

  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold"><Workflow size={18} aria-hidden />{t('topologyTitle')}</h2>
      <div className="roz-zoom">
        <div className="flex rounded-lg border p-0.5">
          <button type="button" aria-label={t('zoomOut')} onClick={() => zoom(1 / 1.2)}><Minus size={15} /></button>
          <button type="button" aria-label={t('resetZoom')} title={t('resetZoom')} className="min-w-14 tabular-nums" onClick={() => center(1)}>
            {Math.round(view.scale * 100)}%
          </button>
          <button type="button" aria-label={t('zoomIn')} disabled={view.scale >= MAX_SCALE} onClick={() => zoom(1.2)}><Plus size={15} /></button>
        </div>
        <button type="button" className="bg-muted/60" onClick={() => center()}><Maximize size={14} aria-hidden />{t('fitTopology')}</button>
        <button type="button" aria-label={t('common:buttons.close')} onClick={close}><X size={17} /></button>
      </div>
    </div>
    <div className="roz-canvas" ref={canvas} data-dragging={!!drag || undefined}
      onPointerDown={event => {
        // React also bubbles pointer events from menus and confirmations portalled outside the canvas.
        if (event.button !== 0 || drag || !(event.target instanceof Element) ||
            !event.currentTarget.contains(event.target) || event.target.closest('.roz-node')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y });
      }}
      onPointerMove={event => {
        if (drag && event.pointerId === drag.id) setView(constrain(event.clientX - drag.x, event.clientY - drag.y, view.scale));
      }}
      onLostPointerCapture={() => setDrag(undefined)}
      onFocusCapture={event => {
        // A keyboard user can tab to a card outside the panned area. Bring it back into view.
        const node = event.target.closest('.roz-node');
        if (!node || !event.target.matches(':focus-visible') || event.target.closest('.roz-preview')) return;
        const box = node.getBoundingClientRect();
        const frame = event.currentTarget.getBoundingClientRect();
        if (box.left < frame.left || box.right > frame.right || box.top < frame.top || box.bottom > frame.bottom) {
          setView({ ...view, x: view.x + frame.left - box.left + (frame.width - box.width) / 2,
            y: view.y + frame.top - box.top + (frame.height - box.height) / 2 });
        }
      }}>
      <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}>
        {children(!!drag)}
      </div>
    </div>
    <p className="flex items-center gap-2 border-t px-5 py-3 text-xs text-muted-foreground"><Move size={14} aria-hidden />{t('topologyHint')}</p>
  </>;
}

/** ActiveTaskGroup reuses its nodes and edges in a separate pan/zoom viewport. */
export function TaskTopologyViewer(props: ViewerProps) {
  const { t } = useTranslation('roz');
  // Let a nested task confirmation consume Escape before closing the viewer.
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  return (
    <Dialog open={open} onOpenChange={next => {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const menuOpen = dialog.current?.querySelector('[aria-haspopup="menu"][aria-expanded=true]');
      if (next || (dialogs[dialogs.length - 1] === dialog.current && !menuOpen)) setOpen(next);
    }}>
      <DialogTrigger aria-haspopup="dialog"><Maximize2 aria-hidden size={14} />{t('enlargeTopology')}</DialogTrigger>
      <DialogContent ref={dialog} aria-label={t('topologyTitle')} className="flex h-[88dvh] w-[94vw] max-w-none flex-col overflow-hidden">
        <Canvas {...props} close={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}
