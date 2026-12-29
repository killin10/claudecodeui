import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, Plus, X } from 'lucide-react';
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
      className="absolute end-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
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

/** Compact, ordered navigation directly below the expanded Roz card. */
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
  // Match the project tree's root row (41px, plus 6px on desktop) inside the 12px header inset.
  // Keep the dot's overhang inside the scrolling nav.
  return <nav aria-label={t('threadList')} className="mt-1 max-h-[min(26dvh,18rem)] overflow-y-auto overscroll-contain ps-[29px] text-xs md:ps-[35px]">
    {(shown ? items : items.slice(0, PREVIEW_SIZE)).map(item => {
      const chosen = current === item.id;
      return <Link key={item.id} title={item.title} ref={chosen ? selected : undefined}
        to={'/roz?thread=' + item.id} state={{ rozChat: true }} aria-current={chosen ? 'page' : undefined}
        className={'relative flex min-h-8 items-center rounded-lg pe-2 ps-3 focus-visible:outline-offset-[-2px] ' +
          (chosen ? 'bg-teal-600/10 font-semibold text-teal-800 dark:bg-teal-400/15 dark:text-teal-200'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground')}>
        <ThreadStatus id={item.id} />
        <bdi className="min-w-0 flex-1 truncate">{item.title}</bdi>
      </Link>;
    })}
    {more > 0 && !hiddenSelection && <button type="button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}
      className="flex min-h-8 w-full items-center gap-1 rounded-lg ps-3 text-muted-foreground hover:bg-muted hover:text-foreground">
      <ChevronDown size={13} className={expanded ? 'rotate-180' : ''} />
      {expanded ? t('threadCollapse') : t('threadExpand', { count: more })}
    </button>}
    {active?.failed && <button className="min-h-8 px-5 text-muted-foreground underline" onClick={active.load}>
      {t('common:buttons.retry')}
    </button>}
  </nav>;
}
