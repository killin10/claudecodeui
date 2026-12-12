import { useTranslation } from 'react-i18next';

/** Used by Roz entry points to signal an unread message in Roz's Mineral Teal accent. */
export function RozMessageDot({ className = '' }: { className?: string }) {
  const { t } = useTranslation('roz');
  return <span role="img" aria-label={t('unread')} title={t('unread')}
    className={`inline-block size-1.5 shrink-0 rounded-full bg-teal-600 ring-2 ring-background dark:bg-teal-400 ${className}`} />;
}
