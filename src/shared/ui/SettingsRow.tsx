import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsRowProps = {
  label: string;
  htmlFor?: string;
  wideControl?: boolean;
  description?: string;
  children: ReactNode;
  className?: string;
};

/** Used by settings and personal-agent to lay out one labelled setting and its control. */
export function SettingsRow({ label, htmlFor, description, children, className, wideControl }: SettingsRowProps) {
  return (
    <div className={cn('flex items-center justify-between gap-4 px-4 py-4', wideControl && 'flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-4', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}</div>
        {description && (
          <div id={htmlFor ? htmlFor + '-hint' : undefined} className="mt-0.5 text-sm text-muted-foreground">{description}</div>
        )}
      </div>
      <div className={cn('min-w-0 flex-shrink-0', wideControl && 'sm:w-3/5')}>{children}</div>
    </div>
  );
}
