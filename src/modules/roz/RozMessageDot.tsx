import { useTranslation } from 'react-i18next';

/** Used by assistant entry points to distinguish an unread message from live work or a task warning. */
export function RozMessageDot({ className = '' }: { className?: string }) {
  const { t } = useTranslation('roz');
  return <span role="img" aria-label={t('unread')} title={t('unread')}
    className={`inline-block size-2 shrink-0 rounded-full bg-sky-500 ring-2 ring-background ${className}`} />;
}
