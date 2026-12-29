import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Reply, X } from 'lucide-react';

import { rozReplyBody, type RozMessageReply } from '@shared/roz';

/** One-line jump target shared by the Roz composer, transcript and frozen Side Chat. */
export function ReplyHeader({ target, author, cancel, onLocate }: { target: RozMessageReply; author: string; cancel?: () => void; onLocate?: () => void }) {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  const { search } = useLocation();
  // Older manual replies stored the full form. Match the same clean question on a provider id change.
  const body = rozReplyBody(target.body);
  const chars = Array.from(body.trim().replace(/\s+/g, ' '));
  const preview = (chars.length > 76 ? '…' : '') + chars.slice(-76).join('');
  return <div data-message-reply data-quote-ignore="true"
    className={`mb-1 flex min-w-0 items-center gap-1 text-xs ${cancel ? 'rounded-xl border border-border bg-card px-2 py-1 shadow-sm' : 'border-s-2 border-teal-600/50 ps-1'}`}>
    <button type="button" title={t('followupLocate')} className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded px-1 text-start hover:bg-muted"
      onClick={onLocate ?? (() => navigate({ search }, { replace: true, state: { rozMessageReply: { ...target, body } } }))}>
      <Reply size={14} aria-hidden className="shrink-0 text-teal-700 dark:text-teal-300" />
      <bdi className="max-w-[30%] shrink-0 truncate font-medium">{author}</bdi>
      {/* Clip from the start so the final question remains visible even on a phone. */}
      <span dir="rtl" className="truncate text-muted-foreground"><bdi>{preview}</bdi></span>
    </button>
    {cancel && <button type="button" aria-label={t('cancelMessageReply')} onClick={cancel}
      className="grid size-8 shrink-0 place-items-center rounded-lg hover:bg-muted"><X size={15} /></button>}
  </div>;
}
