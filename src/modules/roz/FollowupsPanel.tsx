import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Check, Clock3, Ellipsis, Reply, CornerDownLeft, Link2, MessagesSquare, Pencil, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useThreads } from '@/modules/roz/context/ThreadContext';
import { FollowupsContext as Context } from '@/modules/roz/context/FollowupsContext';
import type { ChatMessage } from '@/shared/types';
import { ActionMenu } from '@/shared/ui/ActionMenu';
import { cn } from '@/shared/utils';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import { useFollowups, type ReferenceState } from '@/modules/roz/hooks/useFollowups';
import { FOLLOWUP_DAY, FOLLOWUP_LIMITS as limits, type Followup, type RozTaskEvent } from '@shared/roz';

/** RozPage shares owner-scoped captures across all tabs, even before chat has a session. */
export function FollowupsProvider({ session, children, saved }: {
  session: string; children: ReactNode; saved?: ReferenceState;
}) {
  const value = useFollowups(session, true, saved);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

type State = ReturnType<typeof useFollowups>;
const action =
  'inline-flex min-h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50';
const primaryTone = 'text-teal-700 hover:bg-teal-50 dark:text-teal-300 dark:hover:bg-teal-950/60';
const primary = action + ' ' + primaryTone;

const FOOTER_ACTION =
  'inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-medium leading-[15px] transition-colors disabled:opacity-50';
const FOOTER_TONE = 'text-muted-foreground hover:bg-muted hover:text-foreground';

type MessageActions = { message: ChatMessage; onReply?: (message: ChatMessage) => void; savedRef?: number };

function SaveButton({ event, message, onReply, savedRef }: Partial<MessageActions> & { event?: RozTaskEvent }) {
  const state = useContext(Context);
  const { t } = useTranslation('roz');
  const threads = useThreads();
  if (!state || (event && threads?.threadId !== undefined)) return null;
  const body = event?.body || message?.content?.trim();
  if (!body) return null;
  const nativeId = typeof message?.id === 'string' ? message.id : undefined;
  const ref = event
    ? String(event.id)
    : message?.hostEvent?.id || (nativeId ? state.resolved.get(nativeId)?.ref : undefined);
  const kind = event ? 'task_delivery' : 'main_message';
  // Native history has no timeline ids. A display hint can restore a saved badge,
  // but selecting a new source always uses the server's exact resolution.
  const badgeRef = ref ?? (savedRef ? String(savedRef) : undefined);
  const existing = state.items.find(i => i.anchor.kind === kind && i.anchor.ref === badgeRef);
  const label = t(existing ? 'followupSaved' : 'followupSave');
  const open = (ref: string) => threads?.open({ kind, ref });
  const save = () => {
    if (existing) state.show(existing.id);
    else if (ref) state.capture({ kind, ref }, body, event?.title);
    else if (message) void state.resolve(message.type, body, nativeId);
  };
  const side = () => {
    if (ref) open(ref);
    else if (state.mode === 'off') threads?.missing();
    else if (message) void state.resolve(message.type, body, nativeId, undefined, open, threads?.missing);
  };
  const busy = !!existing && state.busy(existing);
  return <>
    {message?.type === 'assistant' && onReply && <button type="button" data-quote-ignore="true"
      title={t('messageReply')} aria-label={t('messageReply')} className={cn(FOOTER_ACTION, FOOTER_TONE)}
      onClick={() => onReply(message)}>
      <Reply aria-hidden size={14} />
      <span className="sr-only sm:not-sr-only">{t('messageReply')}</span>
    </button>}
    {state.active && existing && <button type="button" title={label} aria-label={label} data-quote-ignore="true"
      disabled={busy} className={cn(FOOTER_ACTION, primaryTone)} onClick={save}>
      <Bookmark aria-hidden size={14} className="fill-current" />
    </button>}
    <ActionMenu className="roz-message-more shrink-0" variant="ghost" size="icon" icon={Ellipsis}
      label={t('messageMore')} iconOnly portal portalWidth={212} focusOnPointerOpen
      menuClassName="min-w-0 max-w-[calc(100vw-16px)]" triggerClassName={cn(FOOTER_ACTION, FOOTER_TONE, 'size-6')}
      items={[
        ...(state.active ? [{ key: 'followup', label, icon: Bookmark, disabled: busy, onSelect: save }] : []),
        { key: 'side', label: t('threadOpen'), icon: MessagesSquare, disabled: threads?.busy, onSelect: side },
      ]} />
  </>;
}

/** Used by RozPage for both conversation and task delivery footers. */
export function MessageFollowup({ message, onReply, savedRef }: MessageActions) {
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
  return <SaveButton message={message} onReply={onReply} savedRef={savedRef} />;
}

function SourcePreview({ excerpt, state }: { excerpt?: string; state: State }) {
  if (!excerpt) return null;
  return (
    <div dir="auto" tabIndex={0} className="max-h-[min(45dvh,24rem)] min-w-0 overflow-y-auto overscroll-contain rounded px-1 focus-visible:outline-primary">
      <TaskMarkdown onNavigate={() => state.setPanel(false)}>{excerpt}</TaskMarkdown>
    </div>
  );
}

function Row({ item, state, onContinue }: { item: Followup; state: State; onContinue?: () => void }) {
  const { t } = useTranslation('roz');
  const threads = useThreads();
  const days = Math.floor((state.now - Math.max(item.updatedAt, item.snoozedUntil ?? 0)) / FOLLOWUP_DAY);
  const later = item.state === 'snoozed';
  const busy = state.busy(item);
  const kind = item.anchor.kind;
  const delivery = kind === 'task_delivery';
  const canPreview = (delivery || kind === 'main_message') && item.source.available && item.source.href;
  const preview = canPreview && state.preview?.id === item.id ? state.preview : undefined;
  const toggle = () => state.togglePreview(item.id);
  // Freeze the version and initial values while incoming snapshots update the card.
  const [editing, setEditing] = useState<Followup>();
  if (editing) {
    return (
      <article data-followup={item.id} className="rounded-xl border border-border bg-card p-3 [overflow-wrap:anywhere]">
        <FollowupForm state={state} initial={editing} item={item} cancel={() => setEditing(undefined)} />
      </article>
    );
  }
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
          {canPreview ? (
            <button type="button" className="w-full text-start hover:underline" aria-expanded={!!preview} onClick={toggle}>
              {item.title}
            </button>
          ) : item.title}
        </h3>
        {item.refining && (
          <span role="status" className="pt-0.5 text-[11px] text-muted-foreground">{t('followupRefining')}</span>
        )}
        {days >= 14 && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {t('followupDays', { days })}
          </span>
        )}
      </div>
      {item.point && <p dir="auto" className="mt-1 text-sm leading-relaxed">{item.point}</p>}
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
        {kind === 'manual' ? null : canPreview ? (
          <button type="button" className={action + ' -ms-2'} aria-expanded={!!preview} onClick={toggle}>
            <Link2 size={13} />
            {t(delivery ? 'eventDelivery' : 'conversation')}
          </button>
        ) : item.source.available && item.source.href ? (
          <Link
            className={action + ' -ms-2'}
            to={item.source.href}
            onClick={() => state.setPanel(false)}
          >
            <Link2 size={13} />
            {t(kind === 'task' ? 'taskDetails' : 'conversation')}
          </Link>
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
      {preview && (
        <div className="mb-2 rounded-lg bg-muted/60 p-2 text-xs leading-relaxed">
          <p role="status" className="mb-1 font-medium">
            {t(preview.excerpt === undefined ? 'common:status.loading' : preview.missed ? 'followupPreview' : 'followupSource')}
          </p>
          <SourcePreview excerpt={preview.excerpt} state={state} />
          {preview.excerpt !== undefined && item.source.href && (
            <Link className={primary + ' -ms-2'} to={item.source.href} state={{ followupLocate: true }} onClick={() => state.setPanel(false)}>
              <Link2 size={13} />
              {t('followupLocate')}
            </Link>
          )}
        </div>
      )}
      <div className="-mx-1 flex flex-wrap items-center gap-0.5 border-t border-border/60 text-muted-foreground">
        {threads && <button type="button" className={primary + ' me-auto'} disabled={busy || threads.busy}
          onClick={() => threads.open({ kind: 'followup', ref: String(item.id) }, item.version)}>
          <MessagesSquare size={14} />{t('threadOpen')}
        </button>}
        {!later && !threads?.threadId && (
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
          aria-label={t('common:buttons.edit')}
          title={t('common:buttons.edit')}
          onClick={() => setEditing(item)}
        >
          <Pencil size={14} />
        </button>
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

function FollowupForm({ state, initial, item, cancel }: {
  state: State;
  initial: NonNullable<State['editor']> & { version?: number };
  item?: Followup;
  cancel?: () => void;
}) {
  const { t } = useTranslation('roz');
  // Human edits remain local until the explicit save succeeds.
  const [value, setValue] = useState(initial);
  const title = value.title.trim();
  const point = value.point.trim();
  // Creation always requires a point. Editing a title-only item still accepts an empty point.
  const requiredPoint = !item || initial.anchor.kind === 'main_message' || initial.anchor.kind === 'task_delivery';
  const busy = !!item && state.busy(item);
  const stale = item && item.version !== initial.version;
  const unchanged = item && title === initial.title && point === initial.point;
  const disabled = busy || !title || (requiredPoint && !point) || unchanged;
  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled) return;
        if (!item) state.save({ anchor: initial.anchor, title, point });
        else if (!stale || window.confirm(t('followupOverwrite'))) {
          void state.edit(item, title, point).then((saved) => { if (saved) cancel?.(); });
        }
      }}
    >
      {stale && (
        <div role="alert" className="space-y-1 rounded-lg bg-muted p-2 text-xs">
          <p>{t('followupOverwrite')}</p>
          <p dir="auto" className="font-medium">{item.title}</p>
          <p dir="auto">{item.point}</p>
        </div>
      )}
      {(['title', 'point'] as const).map((k) => {
        const Field = k === 'title' ? 'input' : 'textarea';
        return (
          <label key={k} className="block">
            {t(k === 'title' ? 'followupTitle' : 'followupPoint')}
            <Field
              required={k === 'title' || requiredPoint}
              disabled={busy}
              dir="auto"
              className="mt-1 block w-full min-w-0 resize-y rounded-lg border border-border bg-background px-3 py-2 text-foreground"
              value={value[k]}
              onChange={(e) => {
                const line = e.target.value.replace(/[\r\n]+/g, ' ');
                setValue({ ...value, [k]: Array.from(line).slice(0, limits[k]).join('') });
              }}
            />
          </label>
        );
      })}
      <div className="flex flex-wrap justify-end gap-1">
        {cancel && (
          <button type="button" disabled={busy} className={action} onClick={cancel}>
            {t('common:buttons.cancel')}
          </button>
        )}
        <button type="submit" disabled={disabled} className={primary}>
          {item ? t('common:buttons.save') : t('followupSave')}
        </button>
      </div>
    </form>
  );
}

function Contents({ state, onContinue }: { state: State; onContinue?: () => void }) {
  const { t } = useTranslation('roz');
  if (state.editor) {
    const { kind, ref } = state.editor.anchor;
    return <FollowupForm key={kind + ':' + ref} state={state} initial={state.editor} />;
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
            onClick={() => {
              if (picker.choose) {
                state.setPanel(false);
                picker.choose(row.anchor.ref);
              } else state.capture(row.anchor, row.excerpt, undefined, true);
            }}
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
            onClick={() => void state.resolve(picker.role, undefined, undefined, picker.before!, picker.choose)}
          >
            {t('chat:session.messages.loadEarlier')}
          </button>
        )}
      </>
    );
  if (state.preview?.id === 0) return (
    <div className="space-y-1 text-sm [overflow-wrap:anywhere]">
      <p role="status" className="font-medium">{t('followupPreview')}</p>
      <SourcePreview excerpt={state.preview.excerpt} state={state} />
    </div>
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

/** RozPage header action and popover for saved items. */
export function FollowupsPanel({ onContinue }: { onContinue?: () => void }) {
  const state = useContext(Context)!;
  const { t } = useTranslation('roz');
  const { panel, setPanel, show, items, note } = state;
  // Measure the real anchor rather than assuming fixed navigation widths.
  const trigger = useRef<HTMLButtonElement>(null);
  // Scope keyboard focus and dismiss only outside interactions.
  const dialog = useRef<HTMLDivElement>(null);
  // Return to the opening control if it still exists.
  const lastFocus = useRef<HTMLElement | null>(null);
  // Align the portalled popover with the header even after a resize.
  const [position, setPosition] = useState({ right: 16, top: 60 });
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
        const targets = dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:enabled, textarea:enabled, a[href]');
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
  }, [panel, state.selected, state.preview]);
  const count = items.filter((i) => i.state === 'open').length;
  const label = t('threadFollowups') + ' ' + (count || items.length);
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
      {state.active && (
        <button
          ref={trigger}
          type="button"
          aria-label={label}
          title={label}
          aria-expanded={panel}
          onClick={() => (panel ? setPanel(false) : show())}
          className={
            'roz-followups inline-flex h-8 min-w-10 shrink-0 items-center justify-center gap-1 rounded-lg px-1 text-xs font-medium hover:bg-muted sm:px-2 ' +
            (count ? 'text-teal-700 dark:text-teal-300' : 'text-muted-foreground')
          }
        >
          <Bookmark size={14} />
          <span className="hidden lg:[@container(min-width:52rem)]:inline">{t('threadFollowups')}</span>
          <span className="rounded-md bg-muted px-1.5 py-0.5 tabular-nums">{count || items.length}</span>
        </button>
      )}
      {!items.length && state.failed && (
        <button type="button" className={action + ' shrink-0'} onClick={() => void state.refresh()} title={t('common:buttons.retry')}>
          <span className="sr-only lg:[@container(min-width:44rem)]:not-sr-only">{t('threadFollowups')}</span> ↻
        </button>
      )}
      {createPortal(
        panel ? (
          <div className="fixed inset-0 z-[100] bg-black/20 min-[701px]:pointer-events-none min-[701px]:bg-transparent">
            <div
              role="dialog"
              aria-label={t('threadFollowups')}
              ref={dialog}
              tabIndex={-1}
              style={{ right: position.right, top: position.top }}
              className="pointer-events-auto absolute flex max-h-[min(75dvh,720px)] w-[440px] flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-xl outline-none max-[700px]:!inset-x-0 max-[700px]:!top-auto max-[700px]:bottom-0 max-[700px]:max-h-[86dvh] max-[700px]:w-full max-[700px]:rounded-b-none max-[700px]:pb-safe-area-inset-bottom"
            >
              <div className="flex items-center gap-2 border-b border-border px-4 py-2">
                <Bookmark size={17} className="text-teal-700 dark:text-teal-300" />
                <h2 className="me-auto text-sm font-semibold">{t('threadFollowups')}</h2>
                <button
                  type="button"
                  className={action}
                  aria-label={t('threadFollowups') + ' · ' + t('common:buttons.close')}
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
