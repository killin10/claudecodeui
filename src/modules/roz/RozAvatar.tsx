import { Sparkles } from 'lucide-react';

import type { RozVisualState } from '@/shared/types';

type RozAvatarProps = {
  state: RozVisualState;
  size?: 'sm' | 'md';
};

const CONTAINER_TONES: Record<'attention' | 'active' | 'paused' | 'idle', string> = {
  attention:
    'bg-amber-500/10 text-amber-700 ring-1 ring-amber-500/35 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-400/30',
  active:
    'bg-primary/[0.08] text-primary ring-1 ring-primary/20 dark:bg-primary/15 dark:ring-primary/25',
  paused:
    'bg-muted text-muted-foreground ring-1 ring-border',
  idle:
    'bg-muted/80 text-foreground/80 ring-1 ring-border/80',
};

/** Renders the branded Roz emblem without a baked-in presence dot. Used by the Roz sidebar, header and identity settings. */
export function RozAvatar({ state, size = 'md' }: RozAvatarProps) {
  const tone = state === 'replying' ? 'active' : state === 'unread' || state === 'scheduled' ? 'idle' : state;
  const boxSize = size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-9 w-9 rounded-xl';
  const iconSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center transition-colors ${boxSize} ${CONTAINER_TONES[tone]}`}
    >
      <Sparkles className={iconSize} strokeWidth={1.9} />
    </span>
  );
}
