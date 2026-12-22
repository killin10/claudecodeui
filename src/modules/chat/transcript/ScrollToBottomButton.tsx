import { ArrowDownIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** ChatInterface and ObservedTranscript anchor this control just above the composer or footer. */
export function ScrollToBottomButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('chat');
  const label = t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' });
  return (
    <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
        title={label}
      >
        <ArrowDownIcon className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
