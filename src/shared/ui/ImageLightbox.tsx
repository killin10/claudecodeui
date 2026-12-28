import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DialogContent, useDialog } from '@/shared/ui/Dialog';

/** Near-fullscreen Dialog panel for the code-editor and file-tree image previews. */
export function ImageLightbox({ name, path, children }: { name: string; path?: string; children: ReactNode }) {
  const { t } = useTranslation('codeEditor');
  const { onOpenChange } = useDialog();

  return (
    <DialogContent
      aria-label={name}
      wrapperClassName="z-[10050]"
      className="flex h-[94dvh] w-[96vw] max-w-none flex-col overflow-hidden bg-background text-foreground"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium" title={name}>{name}</h2>
          {path && <p className="truncate text-xs text-muted-foreground" title={path}>{path}</p>}
        </div>
        <button
          type="button" title={t('actions.close')} aria-label={t('actions.close')}
          onClick={() => onOpenChange(false)}
          className="flex size-9 shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      </div>
      {children}
    </DialogContent>
  );
}
