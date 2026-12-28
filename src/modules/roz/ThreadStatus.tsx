import { useTranslation } from 'react-i18next';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { RozMessageDot } from '@/modules/roz/RozMessageDot';

/** Shared by the sidebar and conversation menu. Unread is independent of waiting/running. */
export function ThreadStatus(props: { variant?: 'sidebar'; id: string } | {
  variant: 'menu'; id?: string; main: { pending: number; running: number };
}) {
  const { id } = props;
  const { t } = useTranslation('roz');
  const { statuses, unreadIds } = useMainPresence();
  const main = props.variant === 'menu' ? props.main : undefined;
  const status = id ? statuses?.get(id) : main;
  const unread = unreadIds?.has(id ?? '');
  const waiting = status?.pending ? t('statusWaiting', { count: status.pending }) : '';
  const running = status?.running ? t('statusActive', { count: status.running }) : '';
  // The menu has room for independent counts and a labelled unread badge.
  if (props.variant === 'menu') return (
    <span className="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 whitespace-nowrap text-xs empty:hidden">
      {running && <span className="shrink-0 text-muted-foreground">{running}</span>}
      {unread && <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-teal-500/[0.12] px-2 py-0.5 font-medium text-teal-800 dark:text-teal-300">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-teal-600 dark:bg-teal-400" />
        {t('unread')}
      </span>}
      {waiting && <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300">
        {waiting}</span>}
    </span>
  );
  return <>
    {waiting ? <span role="img" aria-label={waiting} title={waiting}
      className="grid size-3.5 shrink-0 place-items-center rounded-full bg-amber-500 text-[10px] font-bold leading-none text-amber-950 dark:bg-amber-400">!</span>
      : running && <span role="img" aria-label={running} title={running}
        className="size-3 shrink-0 rounded-full border-2 border-teal-600 border-r-transparent motion-safe:animate-spin dark:border-teal-400 dark:border-r-transparent" />}
    {unread && <RozMessageDot />}
  </>;
}
