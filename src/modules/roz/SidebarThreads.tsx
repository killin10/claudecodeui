import { useLayoutEffect, useRef, useState } from 'react';
import { GitBranch, Minus, Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useMatch, useNavigate } from 'react-router-dom';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { NewThreadForm } from '@/modules/roz/NewThreadForm';
import { ThreadStatus } from '@/modules/roz/ThreadStatus';
import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';

const PREVIEW_SIZE = 4;

/** RozSidebarCard's independent action never visits Main to open a form. */
export function SidebarNewThread() {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  const { key } = useLocation();
  // Restore focus on cancellation and abort the form when its route changes.
  const [openedAt, setOpenedAt] = useState<string>();
  if (openedAt && openedAt !== key) setOpenedAt(undefined);
  return <Dialog open={openedAt === key} onOpenChange={open => setOpenedAt(open ? key : undefined)}>
    <DialogTrigger aria-haspopup="dialog" aria-label={t('threadNew')} title={t('threadNew')}
      className="absolute inset-y-0 end-1.5 my-auto grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
      <Plus size={16} />
    </DialogTrigger>
    <DialogContent aria-label={t('threadNew')} wrapperClassName="z-[110]"
      className="w-[400px] max-w-[calc(100vw-20px)] space-y-4 rounded-2xl bg-card p-5 text-sm text-foreground">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">{t('threadNew')}</h2>
        <button aria-label={t('common:buttons.close')} onClick={() => setOpenedAt(undefined)}><X size={16} /></button>
      </div>
      <NewThreadForm created={id => {
        setOpenedAt(undefined);
        navigate('/roz?thread=' + id, { state: { rozChat: true } });
      }} />
    </DialogContent>
  </Dialog>;
}

/** Compact, ordered navigation inside the expanded Roz sidebar card. */
export function SidebarThreads() {
  const { t } = useTranslation('roz');
  const { active } = useMainPresence();
  const { search } = useLocation();
  const ids = new URLSearchParams(search).getAll('thread');
  const current = useMatch('/roz') && ids.length === 1 ? ids[0] : undefined;
  const items = active?.items ?? [];
  const hiddenSelection = items.findIndex(item => item.id === current) >= PREVIEW_SIZE;
  // Remember manual expansion without letting a deep link hide the selected conversation.
  const [expanded, setExpanded] = useState(false);
  const selected = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    if (hiddenSelection) selected.current?.scrollIntoView?.({ block: 'nearest' });
  }, [hiddenSelection, current]);
  if (!items.length && !active?.failed) return null;
  const more = items.length - PREVIEW_SIZE;
  const shown = expanded || hiddenSelection;
  // Allow the four 44px touch rows and the expand action to fit before scrolling.
  return <nav aria-label={t('threadList')}
    className="max-h-[min(26dvh,18rem)] overflow-y-auto overscroll-contain border-t border-border/65 p-1 text-xs text-muted-foreground [@media(pointer:coarse)]:max-h-[min(36dvh,18rem)]">
    {(shown ? items : items.slice(0, PREVIEW_SIZE)).map(item => {
      const chosen = current === item.id;
      return <Link key={item.id} title={item.title} ref={chosen ? selected : undefined}
        to={'/roz?thread=' + item.id} state={{ rozChat: true }} aria-current={chosen ? 'page' : undefined}
        className={'flex min-h-8 items-center gap-1.5 rounded-lg px-2 transition-colors [@media(pointer:coarse)]:min-h-11 ' +
          (chosen ? 'font-semibold' : 'hover:bg-muted hover:text-foreground')}>
        <ThreadStatus id={item.id} />
        <GitBranch size={13} aria-hidden="true" className={chosen ? 'shrink-0' : 'shrink-0 opacity-70'} />
        <bdi className="min-w-0 flex-1 truncate">{item.title}</bdi>
      </Link>;
    })}
    {more > 0 && !hiddenSelection && <button type="button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}
      className="flex min-h-7 w-full items-center gap-1.5 rounded-lg pe-2 ps-[22px] hover:bg-muted hover:text-foreground [@media(pointer:coarse)]:min-h-11">
      {expanded ? <Minus size={13} /> : <Plus size={13} />}
      {expanded ? t('threadCollapse') : t('threadExpand', { count: more })}
    </button>}
    {active?.failed && <button className="min-h-8 rounded-lg px-5 underline hover:text-foreground" onClick={active.load}>
      {t('common:buttons.retry')}
    </button>}
  </nav>;
}
