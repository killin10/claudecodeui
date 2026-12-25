import { useTranslation } from 'react-i18next';

/** Roz task detail cards share a compact edit action with a card-specific accessible name. */
export function TaskEditButton({ label, disabled, onClick }: {
  label?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('roz');
  return (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick}
      className="shrink-0 rounded-md px-2 py-1 text-xs font-normal text-muted-foreground hover:bg-muted disabled:opacity-50">
      {t('common:buttons.edit')}
    </button>
  );
}
