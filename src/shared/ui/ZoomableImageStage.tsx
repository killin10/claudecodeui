import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Minus, Plus, Scan } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const ZOOM_STEP = 1.25;
const FIT = { scale: null, x: 0, y: 0 };

type Size = { width: number; height: number };
type View = { scale: number | null; x: number; y: number };
type ImageProps = { src: string; alt: string };

function clampOffset(offset: number, overflow: number) {
  const limit = Math.max(0, overflow / 2);
  return Math.min(limit, Math.max(-limit, offset));
}

function boundedView(image: Size, viewport: Size, scale: number, x: number, y: number): View {
  return {
    scale,
    x: clampOffset(x, image.width * scale - viewport.width),
    y: clampOffset(y, image.height * scale - viewport.height),
  };
}

function Control({ label, onClick, disabled, children }: {
  label: string; onClick: () => void; disabled?: boolean; children: ReactNode;
}) {
  return (
    <button
      type="button" title={label} aria-label={label} disabled={disabled} onClick={onClick}
      className="inline-flex h-9 min-w-9 items-center justify-center rounded-md px-1.5 text-xs font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

/** Used by code-editor and file-tree to start each image in a fresh, fitted viewport. */
export function ZoomableImageStage(props: ImageProps) {
  return <ImageCanvas key={props.src} {...props} />;
}

function ImageCanvas({ src, alt }: ImageProps) {
  const { t } = useTranslation('codeEditor');
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  // Fit follows the actual space left below the toolbar, including sidebar resizes.
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  // Intrinsic pixels define 1:1 independently of the initial fit ratio.
  const [image, setImage] = useState<Size | null>(null);
  // A successful blob fetch can still yield an undecodable image.
  const [failed, setFailed] = useState(false);
  // A null scale tracks Fit; manual zoom and pan survive ordinary re-renders.
  const [view, setView] = useState<View>(FIT);

  useEffect(() => {
    const element = canvas.current!;
    function measure() {
      const size = { width: element.clientWidth, height: element.clientHeight };
      drag.current = null;
      setViewport(size);
      // Discard any offset that is no longer reachable after resizing the sidebar.
      if (image) {
        setView(view => view.scale === null ? FIT : boundedView(image, size, view.scale, view.x, view.y));
      }
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [image]);

  const vector = /\.svg$/i.test(alt);
  const ready = image !== null && viewport.width > 0 && viewport.height > 0;
  const fit = ready ? Math.min(viewport.width / image.width, viewport.height / image.height, vector ? Infinity : 1) : 1;
  // Huge diagrams may fit below 25%. ViewBox-only SVGs can have a tiny default
  // intrinsic size, so leave room for a double-click even when Fit exceeds 500%.
  const min = Math.min(0.25, fit);
  const max = Math.max(5, fit * 2);
  const scale = view.scale ?? fit;
  const width = (image?.width ?? 0) * scale;
  const height = (image?.height ?? 0) * scale;
  const canPan = scale > fit && (width > viewport.width || height > viewport.height);
  const percentage = scale < 0.01 ? (scale * 100).toFixed(2) : Math.round(scale * 100);

  const zoom = useCallback((factor: number, x = 0, y = 0) => {
    if (!ready) return;
    setView(previous => {
      const from = previous.scale ?? fit;
      const to = Math.max(min, Math.min(max, from * factor));
      // Keep the pixel under the pointer fixed unless an edge hits the viewport.
      return boundedView(image, viewport, to, x + (previous.x - x) * to / from, y + (previous.y - y) * to / from);
    });
  }, [image, viewport, fit, min, max, ready]);

  useEffect(() => {
    const element = canvas.current!;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (!event.deltaY) return;
      const rect = element.getBoundingClientRect();
      // Trackpads emit many sub-notch pixel deltas. Cap each wheel event at one step.
      const steps = event.deltaMode === 0 ? Math.min(1, Math.abs(event.deltaY) / 100) : 1;
      zoom(ZOOM_STEP ** (-Math.sign(event.deltaY) * steps),
        event.clientX - rect.left - viewport.width / 2, event.clientY - rect.top - viewport.height / 2);
    }
    // React wheel handlers are passive; only this viewport should consume scrolling.
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [viewport, zoom]);

  function stopDrag(event: { pointerId: number }) {
    if (drag.current?.id === event.pointerId) drag.current = null;
  }

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col text-foreground">
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-1 border-b border-border bg-card py-1" dir="ltr">
        <Control label={t('diagram.zoomOut')} disabled={!ready || scale <= min} onClick={() => zoom(1 / ZOOM_STEP)}><Minus /></Control>
        <output className="min-w-12 text-center text-xs tabular-nums">{ready ? `${percentage}%` : '–'}</output>
        <Control label={t('diagram.zoomIn')} disabled={!ready || scale >= max} onClick={() => zoom(ZOOM_STEP)}><Plus /></Control>
        <span className="mx-1 h-4 border-l border-border" />
        <Control label={t('diagram.fit')} disabled={!ready} onClick={() => setView(FIT)}><Scan /></Control>
        <Control label={t('filePreview.actualSize')} disabled={!ready} onClick={() => setView({ scale: 1, x: 0, y: 0 })}>1:1</Control>
      </div>
      <div
        ref={canvas}
        className={`relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-clip bg-muted/30 ${canPan ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
        onDoubleClick={event => {
          if (!ready) return;
          if (scale > fit) return setView(FIT);
          const rect = event.currentTarget.getBoundingClientRect();
          zoom(Math.max(1, fit * 2) / scale,
            event.clientX - rect.left - viewport.width / 2, event.clientY - rect.top - viewport.height / 2);
        }}
        onPointerDown={event => {
          if (!canPan || event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (image && start && start.id === event.pointerId) {
            setView(boundedView(image, viewport, scale, event.clientX - start.x, event.clientY - start.y));
          }
        }}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag}
      >
        {failed ? <p role="alert" className="p-4 text-center text-sm">{t('filePreview.error')}</p> : (
          // Resize the image itself so SVGs rasterize at the requested resolution.
          <img
            src={src} alt={alt} draggable={false}
            className={vector ? 'absolute max-w-none bg-white' : 'absolute max-w-none'}
            style={{ width, height, left: (viewport.width - width) / 2 + view.x, top: (viewport.height - height) / 2 + view.y }}
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
              if (!naturalWidth || !naturalHeight) return setFailed(true);
              setImage({ width: naturalWidth, height: naturalHeight });
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
}
