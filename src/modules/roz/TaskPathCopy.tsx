import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyTextToClipboard } from '@/shared/utils';

/** TaskDetailView, TaskDashboard and TaskWorktree give independent feedback for each output or working directory. */
export function TaskPathCopy({ path, compact = false }: { path: string; compact?: boolean }) {
  const { t } = useTranslation('roz');
  // Restart the feedback interval even if the same path is copied twice in quick succession.
  const [feedback, setFeedback] = useState<{ path: string; copied: boolean }>();
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);

  const result = feedback?.path === path ? feedback.copied : undefined;
  const label = t(result === undefined ? 'common:fileOperations.copyPath' : result ? 'chat:codeBlock.copied' : 'pathCopyFailed');
  return (
    <button type="button" title={label} aria-live="polite"
      className="inline-flex max-w-[50%] items-center justify-center gap-1.5 rounded-md border bg-card px-2 py-1.5 text-xs hover:bg-muted"
      onClick={async () => setFeedback({ path, copied: await copyTextToClipboard(path) })}>
      {result ? <Check aria-hidden size={13} className="shrink-0" /> : <Copy aria-hidden size={13} className="shrink-0" />}
      <span className={result === false ? 'text-destructive' : compact && !result ? 'sr-only' : ''}>{label}</span>
    </button>
  );
}
