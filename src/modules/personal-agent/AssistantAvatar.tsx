import { Sparkles } from 'lucide-react';

import type { AssistantVisualState } from '@/shared/types';

type AssistantAvatarProps = {
  state: AssistantVisualState;
  replying: boolean;
  size?: 'sm' | 'md';
};

const CONTAINER_TONES: Record<'attention' | 'active' | 'paused' | 'idle', string> = {
  attention:
    'bg-gradient-to-br from-amber-500/25 via-amber-400/15 to-orange-500/15 text-amber-700 ring-1 ring-amber-500/40 dark:from-amber-400/25 dark:via-amber-500/15 dark:to-orange-400/15 dark:text-amber-300',
  active:
    'bg-gradient-to-br from-primary/25 via-indigo-500/15 to-emerald-500/15 text-primary ring-1 ring-primary/35 dark:from-primary/30 dark:via-indigo-400/20 dark:to-emerald-400/15',
  paused:
    'bg-muted text-muted-foreground ring-1 ring-border',
  idle:
    'bg-gradient-to-br from-primary/20 via-indigo-500/12 to-sky-500/12 text-primary ring-1 ring-primary/25 dark:from-primary/25 dark:via-indigo-400/15 dark:to-sky-400/15',
};

const DOT_TONES: Record<AssistantVisualState, string> = {
  replying: 'bg-primary motion-safe:animate-pulse',
  unread: 'bg-emerald-500/85',
  scheduled: 'bg-emerald-500/85',
  attention: 'bg-amber-500',
  active: 'bg-emerald-500 motion-safe:animate-pulse',
  paused: 'bg-muted-foreground/60',
  idle: 'bg-emerald-500/85',
};

/** Renders the branded Personal Agent emblem with a live presence status indicator. Used by the assistant sidebar, header and identity settings. */
export function AssistantAvatar({ state, replying, size = 'md' }: AssistantAvatarProps) {
  const tone = state === 'replying' ? 'active' : state === 'unread' || state === 'scheduled' ? 'idle' : state;
  const boxSize = size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-9 w-9 rounded-xl';
  const iconSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';
  const dotSize = size === 'sm' ? 'h-2 w-2' : 'h-2.5 w-2.5';

  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 items-center justify-center shadow-sm transition-colors ${boxSize} ${CONTAINER_TONES[tone]}`}
    >
      <Sparkles className={iconSize} strokeWidth={2} />
      <span className={`absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-background ${dotSize} ${DOT_TONES[state]}`}>
        {replying && state !== 'attention' && <span className="absolute inset-0 rounded-full bg-primary/60 motion-safe:animate-ping" />}
        {state === 'attention' && (
          <span className="absolute inset-0 rounded-full bg-amber-400/75 motion-safe:animate-ping" />
        )}
      </span>
    </span>
  );
}
