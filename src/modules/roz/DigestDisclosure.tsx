import { ChevronDown } from 'lucide-react';
import { useId } from 'react';
import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

/** Shared by Roz digest settings and detail rows to keep disclosure headers and separators consistent. */
export function DigestDisclosure({ title, expanded, toggle, children, badges }: {
  title: ReactNode;
  expanded: boolean;
  toggle: () => void;
  children: ReactNode;
  badges?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="min-w-0">
      <div className="relative flex items-center gap-2 transition-colors hover:bg-muted/30">
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={toggle}
          aria-describedby={badges ? id + '-badges' : undefined}
          className={cn(
            'min-w-0 flex-1 text-start text-sm font-medium [overflow-wrap:anywhere] after:absolute after:inset-0',
            'focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring',
            badges ? 'p-3 pe-0' : 'p-4 pe-0',
          )}>
          {title}
        </button>
        {badges && <div id={id + '-badges'} className="flex max-w-[50%] flex-wrap justify-end gap-1 [overflow-wrap:anywhere]">{badges}</div>}
        <ChevronDown aria-hidden="true" size={16} className={cn(
          'me-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none',
          expanded && 'rotate-180',
        )} />
      </div>
      <div id={id} hidden={!expanded} className="border-t border-border">{children}</div>
    </div>
  );
}
