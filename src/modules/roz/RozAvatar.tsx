import type { RozVisualState } from '@/shared/types';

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

/** Custom dome-head robot mark for Roz. Used by RozAvatar, RozHeaderChip, and RozPage's loading shell. */
export function RozRobotIcon({ className = 'h-4 w-4' }: RozRobotIconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 3v2.2" />
      <circle cx="12" cy="2.6" r="0.9" fill="currentColor" stroke="none" />
      <path d="M5.5 13.5a6.5 6.5 0 0 1 13 0v2.5a3.5 3.5 0 0 1-3.5 3.5H9A3.5 3.5 0 0 1 5.5 16v-2.5Z" />
      <path d="M3.5 13.5v2.5" />
      <path d="M20.5 13.5v2.5" />
      <rect x="8.2" y="11.2" width="7.6" height="4.4" rx="2.2" />
      <circle cx="10.4" cy="13.4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="13.6" cy="13.4" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Renders the branded Roz robot emblem in Mineral Teal without a baked-in presence dot. Used by the Roz sidebar, header and identity settings. */
export function RozAvatar({ state, size = 'md' }: RozAvatarProps) {
  const tone = state === 'replying' ? 'active' : state === 'unread' || state === 'scheduled' ? 'idle' : state;
  const boxSize = size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-9 w-9 rounded-xl';
  const iconSize = size === 'sm' ? 'h-4 w-4' : 'h-[19px] w-[19px]';

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center transition-colors ${boxSize} ${CONTAINER_TONES[tone]}`}
    >
      <RozRobotIcon className={iconSize} />
    </span>
  );
}
