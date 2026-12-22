import { Bot } from 'lucide-react';

import type { RozVisualState } from '@/modules/roz/hooks/useRozOverview';

type RozAvatarProps = {
  state: RozVisualState;
  size?: 'sm' | 'md';
};

type RozRobotIconProps = {
  className?: string;
};

const CONTAINER_TONES: Record<'attention' | 'active' | 'paused' | 'idle', string> = {
  attention:
    'bg-amber-500/10 text-amber-700 ring-1 ring-amber-500/35 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-400/30',
  active:
    'bg-teal-600/[0.15] text-teal-700 ring-1 ring-teal-600/35 dark:bg-teal-400/20 dark:text-teal-200 dark:ring-teal-400/40',
  paused:
    'bg-muted text-muted-foreground ring-1 ring-border',
  idle:
    'bg-teal-600/[0.11] text-teal-700 ring-1 ring-teal-600/25 dark:bg-teal-400/15 dark:text-teal-300 dark:ring-teal-400/30',
};

/** Industrial robot mark for Roz. Used by RozAvatar, RozHeaderChip, and RozPage's loading shell. */
export function RozRobotIcon({ className = 'h-4 w-4' }: RozRobotIconProps) {
  return <Bot aria-hidden="true" strokeWidth={1.85} className={className} />;
}

/** Renders the branded Roz robot emblem in Mineral Teal without a baked-in presence dot. Used by the Roz sidebar, header and identity settings. */
export function RozAvatar({ state, size = 'md' }: RozAvatarProps) {
  const tone = state === 'replying' ? 'active' : state === 'unread' || state === 'scheduled' ? 'idle' : state;
  const boxSize = size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-9 w-9 rounded-xl';
  const iconSize = size === 'sm' ? 'h-4 w-4' : 'h-[18px] w-[18px]';

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center transition-colors ${boxSize} ${CONTAINER_TONES[tone]}`}
    >
      <RozRobotIcon className={iconSize} />
    </span>
  );
}
