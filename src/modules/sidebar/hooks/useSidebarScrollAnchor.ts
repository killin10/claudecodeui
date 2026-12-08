import { useEffect, useLayoutEffect, useRef } from 'react';

type Anchor = { id: string; top: number };

const MAX_ANCHORS = 3;

function captureVisibleAnchors(node: HTMLElement): Anchor[] {
  const containerTop = node.getBoundingClientRect().top;
  const anchors: Anchor[] = [];
  const elements = node.querySelectorAll<HTMLElement>('[data-sidebar-session-id]');
  for (let i = 0; i < elements.length; i++) {
    const row = elements[i];
    const id = row.dataset.sidebarSessionId;
    if (!id) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom > containerTop) {
      anchors.push({ id, top: rect.top - containerTop });
      if (anchors.length >= MAX_ANCHORS) break;
    }
  }
  return anchors;
}

/** SidebarContent uses stable session rows to keep the viewport through live reordering. */
export function useSidebarScrollAnchor(viewKey: string, listRevision?: unknown) {
  // Geometry is captured after layout and on user scroll, before the next list commit.
  const container = useRef<HTMLDivElement>(null);
  const previous = useRef<{ key: string; anchors: Anchor[]; scrollTop: number } | null>(null);
  const anchorRevision = listRevision === undefined ? Symbol() : listRevision;

  useEffect(() => {
    const node = container.current;
    if (!node) return;
    let rafId: number | null = null;
    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        previous.current = {
          key: viewKey,
          scrollTop: node.scrollTop,
          anchors: captureVisibleAnchors(node),
        };
      });
    };
    node.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      node.removeEventListener('scroll', handleScroll);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [viewKey]);

  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const saved = previous.current;
    if (saved?.key === viewKey && saved.scrollTop > 0 && saved.anchors.length > 0) {
      const wanted = new Map(saved.anchors.map((anchor, index) => [anchor.id, { anchor, index }]));
      let bestMatch: { row: HTMLElement; anchor: Anchor; index: number } | null = null;
      const elements = node.querySelectorAll<HTMLElement>('[data-sidebar-session-id]');
      for (let i = 0; i < elements.length; i++) {
        const row = elements[i];
        const id = row.dataset.sidebarSessionId;
        if (!id) continue;
        const candidate = wanted.get(id);
        if (!candidate) continue;
        if (!bestMatch || candidate.index < bestMatch.index) {
          bestMatch = { row, anchor: candidate.anchor, index: candidate.index };
          if (bestMatch.index === 0) break;
        }
      }
      if (bestMatch) {
        const containerTop = node.getBoundingClientRect().top;
        node.scrollTop += bestMatch.row.getBoundingClientRect().top - containerTop - bestMatch.anchor.top;
      }
    }
    previous.current = {
      key: viewKey,
      scrollTop: node.scrollTop,
      anchors: captureVisibleAnchors(node),
    };
  }, [viewKey, anchorRevision]);

  return container;
}
