import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Check, ChevronRight, Clock3, CornerDownLeft, Link2, X } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { FollowupsContext as Context } from '@/modules/roz/context/FollowupsContext';
import type { ChatMessage } from '@/shared/types';
import { cn } from '@/shared/utils';
import { useFollowups } from '@/modules/roz/hooks/useFollowups';
import { FOLLOWUP_DAY, FOLLOWUP_LIMITS as limits, type Followup, type RozTaskEvent } from '@shared/roz';

export function FollowupsProvider({ session, children }: { session: string; children: ReactNode }) {
  const value = useFollowups(session);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

type State = ReturnType<typeof useFollowups>;
const action =
  'inline-flex min-h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50';
const primaryTone = 'text-teal-700 hover:bg-teal-50 dark:text-teal-300 dark:hover:bg-teal-950/60';
const primary = action + ' ' + primaryTone;

function SaveButton({ event, message }: { event?: RozTaskEvent; message?: ChatMessage }) {
  const state = useContext(Context);
  const { t } = useTranslation('roz');
  if (!state?.active) return null;
  const body = event?.body || message?.content?.trim();
  if (!body) return null;
  const nativeId = typeof message?.id === 'string' ? message.id : undefined;
  const ref = event
    ? String(event.id)
    : message?.hostEvent?.id || (nativeId ? state.resolved.get(nativeId)?.ref : undefined);
  const kind = event ? 'task_delivery' : 'main_message';
  const existing = state.items.find((i) => i.anchor.kind === kind && i.anchor.ref === ref);
  const Icon = existing ? Check : Bookmark;
  const label = t(existing ? 'followupSaved' : 'followupSave');
  return (
    <button
      type="button"
      data-quote-ignore="true"
      title={label}
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-medium leading-[15px] transition-colors disabled:opacity-50',
        existing ? primaryTone : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
      disabled={!!existing && state.busy(existing)}
      onClick={() => {
        if (existing) state.show(existing.id);
        else if (ref) state.capture({ kind, ref }, body, event?.title);
        else if (message) void state.resolve(message.type, body, nativeId);
      }}
    >
      <Icon size={14} className="hidden md:block" />
      {label}
    </button>
  );
}

/** Used by RozPage for both conversation and task delivery footers. */
export function MessageFollowup({ message }: { message: ChatMessage }) {
  // Only archived conversation turns have null data. Never resolve a task event as a main message.
  if (message.hostEvent && message.hostEvent.data !== null) {
    const event = message.hostEvent.data as RozTaskEvent | undefined;
    return event?.kind === 'delivery' && !event.deleted && Number.isSafeInteger(event.id) && event.id > 0 &&
      typeof event.title === 'string' && typeof event.body === 'string' && event.body.trim()
      ? <SaveButton event={event} />
      : null;
  }
  if (
    (message.type !== 'user' && message.type !== 'assistant') ||
    message.isTaskNotification ||
    message.isCompactSummary ||
    message.compact ||
    message.commandName ||
    String(message.id).startsWith('local_')
  )
    return null;
  return <SaveButton message={message} />;
}

function Row({ item, state, onContinue }: { item: Followup; state: State; onContinue?: () => void }) {
  const { t } = useTranslation('roz');
  const days = Math.floor((state.now - Math.max(item.updatedAt, item.snoozedUntil ?? 0)) / FOLLOWUP_DAY);
  const later = item.state === 'snoozed';
  const busy = state.busy(item);
  const kind = item.anchor.kind;
  const delivery = kind === 'task_delivery';
  const direct = kind === 'task' || kind === 'session';
  return (
    <article
      data-followup={item.id}
      className={
        'rounded-xl border p-3 pb-1.5 [overflow-wrap:anywhere] ' +
        (state.selected === item.id ? 'border-teal-600/60 bg-teal-500/5' : 'border-border/75 bg-card')
      }
    >
      <div className="flex flex-wrap items-start gap-1.5">
        <h3 dir="auto" className="min-w-0 flex-1 text-sm font-semibold leading-5">
          {item.title}
        </h3>
        {days >= 14 && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {t('followupDays', { days })}
          </span>
        )}
      </div>
      {item.point && <p dir="auto" className="mt-1 text-sm leading-relaxed">{item.point}</p>}
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
        {kind === 'manual' ? null : direct && item.source.available && item.source.href ? (
          <Link className={action + ' -ms-2'} to={item.source.href} onClick={() => state.setPanel(false)}>
            <Link2 size={13} />
            {t(kind === 'task' ? 'taskDetails' : 'conversation')}
          </Link>
        ) : item.source.available ? (
          <button
            type="button"
            disabled={busy}
            className={action + ' -ms-2'}
            onClick={() => void state.inspect(item.id)}
          >
            <Link2 size={13} />
            {t(delivery ? 'eventDelivery' : 'conversation')}
            <ChevronRight size={11} className="rtl:rotate-180" />
          </button>
        ) : (
          <span>
            {t(delivery || kind === 'task' ? 'deletedTask' : 'followupConflict')}
            {item.source.excerpt && <> · <bdi>{item.source.excerpt}</bdi></>}
          </span>
        )}
        <span className="inline-flex items-center gap-1">
          {later && <Clock3 size={12} />}
          {new Date(later ? item.snoozedUntil! : item.updatedAt).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })}
        </span>
      </div>
      {item.source.available && state.preview?.id === item.id && (
        <div className="mb-2 max-h-44 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/60 p-2 text-xs leading-relaxed">
          <p dir="auto">{state.preview.excerpt}</p>
          {delivery && item.source.href && (
            <Link className={primary} to={item.source.href} onClick={() => state.setPanel(false)}>
              {t('followupDelivery')}
            </Link>
          )}
        </div>
      )}
      <div className="-mx-1 flex flex-wrap items-center gap-0.5 border-t border-border/60 text-muted-foreground">
        {!later && (
          <button
            type="button"
            disabled={busy}
            className={primary + ' me-auto'}
            onClick={() => {
              state.resume(item);
              onContinue?.();
            }}
          >
            <CornerDownLeft size={14} />
            {t('followupContinue')}
          </button>
        )}
        <button
          type="button"
          className={action}
          disabled={busy}
          onClick={() => state.change(item, later ? 'resume' : 'snooze')}
        >
          {t(later ? 'resume' : 'followupSnooze')}
        </button>
        <button type="button" className={action} disabled={busy} onClick={() => state.change(item, 'close')}>
          {t('followupClose')}
        </button>
      </div>
    </article>
  );
}

function CaptureForm({ state }: { state: State }) {
  const { t } = useTranslation('roz');
  const initial = state.editor!;
  // Human edits remain local until the explicit save succeeds.
  const [value, setValue] = useState(initial);
  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        state.save(value);
      }}
    >
      {(['title', 'point'] as const).map((k) => (
        <label key={k} className="block">
          {t(k === 'title' ? 'followupTitle' : 'followupPoint')}
          <input
            required
            dir="auto"
            className="mt-1 block w-full rounded-lg border bg-background px-3 py-2"
            value={value[k]}
            onChange={(e) => setValue({ ...value, [k]: Array.from(e.target.value).slice(0, limits[k]).join('') })}
          />
        </label>
      ))}
      <button type="submit" className={primary}>
        {t('followupSave')}
      </button>
    </form>
  );
}

function Contents({ state, onContinue }: { state: State; onContinue?: () => void }) {
  const { t } = useTranslation('roz');
  if (state.editor) {
    const { kind, ref } = state.editor.anchor;
    return <CaptureForm key={kind + ':' + ref} state={state} />;
  }
  const picker = state.picker;
  if (picker)
    return (
      <>
        <h3 className="mb-2 text-sm font-medium">{t('followupChoose')}</h3>
        {picker.candidates.map((row) => (
          <button
            key={row.anchor.ref}
            type="button"
            className="mb-2 block w-full rounded-lg border p-3 text-start text-sm [overflow-wrap:anywhere] hover:bg-muted"
            onClick={() => state.capture(row.anchor, row.excerpt, undefined, true)}
          >
            <span className="block text-xs text-muted-foreground">
              {new Date(row.at).toLocaleString()} · #{row.anchor.ref}
            </span>
            {row.excerpt}
          </button>
        ))}
        {picker.before && (
          <button
            type="button"
            className={action}
            onClick={() => void state.resolve(picker.role, undefined, undefined, picker.before!)}
          >
            {t('chat:session.messages.loadEarlier')}
          </button>
        )}
      </>
    );
  const stale = state.items.some((i) => state.now - Math.max(i.updatedAt, i.snoozedUntil ?? 0) >= limits.stale);
  return (
    <div className="space-y-2">
      {state.failed && (
        <button type="button" className={action} onClick={() => void state.refresh()}>
          {t('common:messages.networkError')} · {t('common:buttons.retry')}
        </button>
      )}
      {state.items.length >= limits.auto && (
        <p className="px-1 py-1 text-xs text-muted-foreground">
          {state.items.length} / {limits.manual} ·{' '}
          {t(
            state.items.length >= limits.manual
              ? 'followupFull'
              : state.mode === 'auto'
                ? 'followupPaused'
                : 'followupClean',
          )}
        </p>
      )}
      {!state.items.length && !state.failed && (
        <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
          <Check size={22} />
          {t('followupEmpty')}
        </div>
      )}
      {(['open', 'snoozed'] as const).map((status) => {
        const group = state.items.filter((i) => i.state === status);
        return (
          group.length > 0 && (
            <section key={status} className="space-y-2">
              {status === 'snoozed' ? (
                <h3 className="px-1 py-1 text-xs font-semibold text-muted-foreground">
                  {t('followupLater')} · {group.length}
                </h3>
              ) : (
                stale && <p className="px-1 text-xs text-muted-foreground">{t('followupClean')}</p>
              )}
              {group.map((item) => (
                <Row key={item.id} item={item} state={state} onContinue={onContinue} />
              ))}
            </section>
          )
        );
      })}
    </div>
  );
}

export function FollowupsPanel({ onContinue }: { onContinue?: () => void }) {
  const state = useContext(Context)!;
  const { t } = useTranslation('roz');
  const { panel, setPanel, show, inspect, active, items, note } = state;
  // Measure the real anchor rather than assuming fixed navigation widths.
  const trigger = useRef<HTMLButtonElement>(null);
  // Scope keyboard focus and dismiss only outside interactions.
  const dialog = useRef<HTMLDivElement>(null);
  // Return to the opening control if it still exists.
  const lastFocus = useRef<HTMLElement | null>(null);
  // Align the portalled popover with the header even after a resize.
  const [position, setPosition] = useState({ right: 16, top: 60 });
  const location = useLocation();
  const navigate = useNavigate();
  const sourceId = Number(new URLSearchParams(location.search).get('followupSource'));
  const linked = items.find((i) => i.id === sourceId);
  useEffect(() => {
    if (!active || !Number.isSafeInteger(sourceId) || sourceId <= 0) return;
    show(sourceId);
    if (linked?.source.available) void inspect(sourceId);
    navigate({ search: '' }, { replace: true });
  }, [active, linked?.source.available, sourceId, show, inspect, navigate]);
  useLayoutEffect(() => {
    if (!panel) return;
    const update = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (rect)
        setPosition({
          right: Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - 452)),
          top: rect.bottom + 10,
        });
    };
    update();
    const previous = document.activeElement;
    lastFocus.current = previous instanceof HTMLElement ? previous : null;
    dialog.current?.focus();
    function dismiss(e: Event) {
      if (!dialog.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) setPanel(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPanel(false);
      }
      if (e.key === 'Tab' && dialog.current) {
        const targets = dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input, a[href]');
        const first = targets[0],
          last = targets[targets.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
      const focus = lastFocus.current?.isConnected
        ? lastFocus.current
        : document.querySelector<HTMLTextAreaElement>('.chat-composer-shell textarea');
      focus?.focus({ preventScroll: true });
    };
  }, [panel, setPanel]);
  useLayoutEffect(() => {
    if (panel && state.selected)
      dialog.current
        ?.querySelector<HTMLElement>('[data-followup="' + state.selected + '"]')
        ?.scrollIntoView?.({ block: 'nearest' });
  }, [panel, state.selected]);
  const count = items.filter((i) => i.state === 'open').length;
  const label = (count ? 'Follow-ups' : t('followupLater')) + ' ' + (count || items.length);
  const undo = note?.undo;
  const title = undo?.target.title ?? items.find((i) => i.id === undo?.target.id)?.title;
  const notification = note && (
    <div
      role="status"
      className="flex min-h-11 items-center gap-2 rounded-xl border border-border bg-card px-3 text-xs text-foreground shadow-lg"
    >
      <span className="min-w-0 flex-1 break-words">
        {note.label}
        {title ? ' · ' + title : ''}
      </span>
      {undo && (
        <button
          type="button"
          className={primary + ' shrink-0'}
          onClick={() => state.change(undo.target, undo.action, undo.until, true)}
        >
          {t('followupUndo')}
        </button>
      )}
    </div>
  );
  return (
    <>
      {!!items.length && (
        <button
          ref={trigger}
          type="button"
          aria-label={label}
          title={label}
          aria-expanded={panel}
          onClick={() => (panel ? setPanel(false) : show())}
          className={
            'inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1 rounded-lg px-1 text-xs font-medium hover:bg-muted sm:px-2 ' +
            (count ? 'text-teal-700 dark:text-teal-300' : 'text-muted-foreground')
          }
        >
          <Bookmark size={14} />
          <span className="hidden lg:inline">{count ? 'Follow-ups' : t('followupLater')}</span>
          <span className="rounded-md bg-muted px-1.5 py-0.5 tabular-nums">{count || items.length}</span>
        </button>
      )}
      {!items.length && state.failed && (
        <button type="button" className={action} onClick={() => void state.refresh()} title={t('common:buttons.retry')}>
          Follow-ups ↻
        </button>
      )}
      {createPortal(
        panel ? (
          <div className="fixed inset-0 z-[100] bg-black/20 min-[701px]:pointer-events-none min-[701px]:bg-transparent">
            <div
              role="dialog"
              aria-label="Follow-ups"
              ref={dialog}
              tabIndex={-1}
              style={{ right: position.right, top: position.top }}
              className="pointer-events-auto absolute flex max-h-[min(75dvh,720px)] w-[440px] flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-xl outline-none max-[700px]:!inset-x-0 max-[700px]:!top-auto max-[700px]:bottom-0 max-[700px]:max-h-[86dvh] max-[700px]:w-full max-[700px]:rounded-b-none max-[700px]:pb-safe-area-inset-bottom"
            >
              <div className="flex items-center gap-2 border-b border-border px-4 py-2">
                <Bookmark size={17} className="text-teal-700 dark:text-teal-300" />
                <h2 className="me-auto text-sm font-semibold">Follow-ups</h2>
                <button
                  type="button"
                  className={action}
                  aria-label={'Follow-ups · ' + t('common:buttons.close')}
                  onClick={() => setPanel(false)}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="min-h-0 overflow-y-auto overscroll-contain bg-background/50 p-3">
                <Contents state={state} onContinue={onContinue} />
              </div>
              {notification && <div className="p-2">{notification}</div>}
            </div>
          </div>
        ) : (
          notification && (
            <div className="fixed end-3 top-[calc(4rem+env(safe-area-inset-top))] z-[101] w-max max-w-[min(90vw,440px)]">
              {notification}
            </div>
          )
        ),
        document.body,
      )}
    </>
  );
}
