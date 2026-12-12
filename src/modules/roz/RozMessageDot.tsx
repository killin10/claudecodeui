import { useTranslation } from 'react-i18next';

/** Used by Roz entry points to signal an unread message without introducing an extra status hue. */
export function RozMessageDot({ className = '' }: { className?: string }) {
  const { t } = useTranslation('roz');
  return <span role="img" aria-label={t('unread')} title={t('unread')}
    className={`inline-block size-1.5 shrink-0 rounded-full bg-primary ring-2 ring-background ${className}`} />;
}
