import { useId } from 'react';
import { AlertTriangle, Shield } from 'lucide-react';

type Props<T extends string> = {
  title: string;
  description: string;
  options: { value: T; title: string; description: string }[];
  value: string;
  disabled?: boolean;
  onChange: (value: T) => void;
};

/** Rendered by `PermissionsContent` and `DefaultPermissionModeContent` to display each provider's supported modes as a keyboard-accessible radio group. */
export default function PermissionModeCards<T extends string>({ title, description, options, value, onChange, disabled }: Props<T>) {
  const group = useId();
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      <legend className="flex items-center gap-3 text-lg font-medium">
        <Shield aria-hidden="true" className="h-5 w-5 text-green-500" />{title}
      </legend>
      <p className="text-sm text-muted-foreground">{description}</p>
      {options.map(option => {
        const warning = option.value === 'bypassPermissions';
        let style = 'border-border bg-card/50';
        if (option.value === value) {
          style = 'border-border bg-accent';
          if (option.value === 'acceptEdits') style = 'border-green-400 bg-green-50 dark:border-green-600 dark:bg-green-900/20';
          if (warning) style = 'border-orange-400 bg-orange-50 dark:border-orange-600 dark:bg-orange-900/20';
        }
        return (
          <label key={option.value} className={`flex cursor-pointer touch-manipulation items-start gap-3 rounded-lg border p-4 ${style}`}>
            <input type="radio" name={group} value={option.value} checked={value === option.value}
              aria-label={option.title} aria-describedby={`${group}-${option.value}`}
              onChange={() => onChange(option.value)} className="mt-1 h-4 w-4 shrink-0" />
            <span>
              <span className="flex items-center gap-2 font-medium">{option.title}
                {warning && <AlertTriangle aria-hidden="true" className="h-4 w-4 text-orange-600" />}
              </span>
              <span id={`${group}-${option.value}`} className="text-sm text-muted-foreground">{option.description}</span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
