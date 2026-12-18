import DOMPurify from 'dompurify';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import DiagramViewport from '@/modules/code-editor/markdown/DiagramViewport';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function sanitizeSvg(source: string): string | null {
  if (typeof DOMParser === 'undefined' || !/<svg[\s>]/.test(source) || !/<\/svg\s*>/.test(source) || /<!DOCTYPE/i.test(source)) return null;
  const xml = new DOMParser().parseFromString(source, 'image/svg+xml');
  const root = xml.documentElement;
  if (xml.querySelector('parsererror') || root.tagName !== 'svg'
    || (root.namespaceURI && root.namespaceURI !== SVG_NAMESPACE)) return null;

  // Serialize only the root, never XML processing instructions or a document stylesheet.
  const serializer = new XMLSerializer();
  const fragment = DOMPurify.sanitize(serializer.serializeToString(root), {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['foreignObject', 'script', 'style', 'animate', 'animateMotion', 'animateTransform', 'set'],
    RETURN_DOM_FRAGMENT: true,
  });
  const svg = fragment.firstElementChild;
  if (!svg || svg.localName !== 'svg' || svg.namespaceURI !== SVG_NAMESPACE) return null;
  svg.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', SVG_NAMESPACE);
  for (const element of fragment.querySelectorAll('*')) {
    for (const attr of Array.from(element.attributes)) {
      // Keep internal paint servers and markers, never a navigation or remote resource.
      if (/^on/i.test(attr.localName)
        || (attr.localName === 'href' && !attr.value.startsWith('#'))
        || /url\s*\((?!\s*['"]?#)/i.test(attr.value)) {
        element.removeAttributeNode(attr);
      }
    }
  }
  return serializer.serializeToString(svg);
}

function SvgImage({ sanitized, onError }: { sanitized: string; onError: () => void }) {
  const { t } = useTranslation('codeEditor');
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!image.current) return;
    const blob = new Blob([sanitized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    image.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [sanitized]);

  return (
    <img
      ref={image}
      alt={t('diagram.chart')}
      draggable={false}
      onContextMenu={event => event.preventDefault()}
      onError={onError}
      className="pointer-events-none m-0 h-auto max-w-full object-contain"
    />
  );
}

/** Used by chat and code-editor to display SVG fences as inert, local images only. */
export default function SvgDiagram({ code }: { code: string }) {
  const sanitized = useMemo(() => sanitizeSvg(code.trim()), [code]);
  // XML validity alone does not guarantee that the browser can decode the image.
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <DiagramViewport code={code} light>
      {sanitized && failed !== code && <SvgImage sanitized={sanitized} onError={() => setFailed(code)} />}
    </DiagramViewport>
  );
}
