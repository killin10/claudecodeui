import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ChatHostExtension } from '@/shared/types';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import { stripRozReplyPrefix, createClientToken } from '@/shared/utils';
import { redactCredentials } from '@shared/credentials';
import {
  FOLLOWUP_DAY,
  FOLLOWUP_LIMITS as limits,
  unsafeFollowupText,
  type Followup,
  type FollowupAction,
  type FollowupAnchor,
  type FollowupReceipt,
  type FollowupResolution,
  type FollowupSnapshot,
  type FollowupSource,
} from '@shared/roz';

type Target = Pick<Followup, 'id' | 'version'> & Partial<Pick<Followup, 'snoozedUntil' | 'title'>>;
type Undo = { target: Target; action: FollowupAction; until?: number };
type Note = { label: string; undo?: Undo };
type Capture = Pick<Followup, 'anchor' | 'title' | 'point'>;
type Picker = FollowupResolution & { role: string; choose?: (ref: string) => void };
type Pending = {
  key: string; id: number; action?: FollowupAction; until?: number;
  capture?: Capture; refine?: boolean; edit?: Pick<Followup, 'title' | 'point'>;
};

const snapshot = async () => readApiJson<FollowupSnapshot>(await api.roz.followups());
const anchorKey = ({ kind, ref }: FollowupAnchor) => kind + ':' + ref;
const limit = (s: string, n: number) => Array.from(s).slice(0, n).join('');
const normalize = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

/** Prefer the last complete question, otherwise retain the actual last statement. */
export function extractFollowup(body: string, title?: string) {
  // Splitting first can separate a private key or signed query from its marker.
  const raw = redactCredentials(body)
    .replace(/\[([^\[\]]{1,256})\]\([^)]+\)/g, '$1')
    .replace(/[*`]|^#+\s*/gm, '')
    .trim();
  const sentences = raw.match(/[^。！？!\n]+?(?:[。！？!]|\?(?![\w%.-]+=)|\.(?=\s|$)|(?=\n|$))/gu);
  const parts = sentences?.map((s) => s.trim()).filter(Boolean) ?? [];
  const point = parts.filter((s) => /[?？]$/.test(s)).at(-1) || parts.at(-1) || raw;
  const topic = (title || parts[0] || raw).replace(/\s+/g, ' ');
  const safeTitle = unsafeFollowupText(topic) ? '' : limit(topic, limits.title);
  const safePoint = unsafeFollowupText(point) ? '' : limit(point, limits.point);
  return {
    title: safeTitle,
    point: safePoint,
    review: !safeTitle || !safePoint,
  };
}

// Restrict generated Markdown to one trusted destination. Never reinterpret the user's own body.
const plain = (s: string) =>
  s
    .replace(/[\[\]()<>\\`*_~!|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
export function followupText(item: Followup, body: string) {
  const label = plain(item.title) || 'Follow-ups';
  const title = item.source.available && item.source.href ? '[' + label + '](' + item.source.href + ')' : label;
  const point = plain(item.point);
  return title + (point ? ' · ' + point : '') + '\n' + body;
}

function optimistic(items: Followup[], pending: Pending[], now: number) {
  let next = items;
  for (const patch of pending) {
    if (patch.capture && !next.some((i) => anchorKey(i.anchor) === patch.key)) {
      next = [
        {
          ...patch.capture,
          id: patch.id,
          version: 0,
          updatedAt: now,
          state: 'open',
          snoozedUntil: null,
          source: { available: true, href: null },
        },
        ...next,
      ];
    } else if (patch.action === 'close') next = next.filter((i) => i.id !== patch.id);
    else if (patch.action === 'snooze' || patch.action === 'resume') {
      const until = patch.action === 'snooze' ? (patch.until ?? now + FOLLOWUP_DAY) : null;
      next = next.map((i) =>
        i.id !== patch.id ? i : { ...i, state: until ? 'snoozed' : 'open', snoozedUntil: until },
      );
    }
  }
  return next;
}

export type ReferenceState = [Followup | undefined, Dispatch<SetStateAction<Followup | undefined>>];

/** Mounted once under the owner/session key. WS is an invalidation, never the data source. */
export function useFollowups(session: string, enabled = Boolean(session), saved?: ReferenceState) {
  const { t } = useTranslation('roz');
  // Keep the last confirmed snapshot visible across transient failures.
  const [data, setData] = useState<FollowupSnapshot>();
  // Distinguish an unavailable list from a successful empty read.
  const [failed, setFailed] = useState(false);
  // Only unacknowledged operations are overlaid on authoritative reads.
  const [pending, setPending] = useState<Pending[]>([]);
  // Prevent double writes before pending state renders.
  const locks = useRef(new Map<string, Pending>());
  // UUID anchors are not numbers. Allocate once per write so concurrent rows
  // keep their identity when an earlier write leaves the pending list.
  const nextTemporaryId = useRef(-1);
  // One ephemeral receipt holds the inverse operation, never a copy of source text.
  const [note, setNote] = useState<Note>();
  // Freeze the selected version so another tab cannot silently change the reference.
  const local = useState<Followup>();
  const [draft, setDraft] = saved ?? local;
  // An open panel survives removal of its last item for undo.
  const [panel, setPanel] = useState(false);
  // Locate an existing capture without changing its order.
  const [selected, setSelected] = useState<number>();
  // Keep text under human review separate from saved items.
  const [editor, setEditor] = useState<Capture>();
  // Unmatched or ambiguous native messages require an explicit source.
  const [picker, setPicker] = useState<Picker>();
  // Only expand the source the user requested.
  const [preview, setPreview] = useState<{ id: number; excerpt?: string; missed?: boolean }>();
  // Cache confirmed native-to-timeline associations for this session only.
  const [resolved, setResolved] = useState(new Map<string, FollowupAnchor>());
  // Invalidate outstanding callbacks on owner or session replacement.
  const generation = useRef(0);
  // Coalesce reads, including the refresh awaited by a mutation.
  const flight = useRef<Promise<void> | undefined>(undefined);
  // An invalidation during a read requires a fresh tail read.
  const dirty = useRef(false);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    dirty.current = true;
    if (flight.current) return flight.current;
    const gen = generation.current;
    flight.current = (async () => {
      while (dirty.current && gen === generation.current) {
        dirty.current = false;
        try {
          const next = await snapshot();
          if (gen !== generation.current || dirty.current) continue;
          setData(next);
          setFailed(false);
        } catch {
          if (gen === generation.current) setFailed(true);
        }
      }
      // Release in the same job as the final dirty check. A separate finally
      // would swallow an invalidation queued between the check and release.
      if (gen === generation.current) flight.current = undefined;
    })();
    return flight.current;
  }, [enabled]);
  useRealtimePolling({
    enabled,
    onRefresh: refresh,
    connectedPollMs: 60000,
    disconnectedPollMs: 15000,
    onEvent(event, reload) {
      // Only an automatic rewrite can carry a creation undo forward, never a human edit.
      if (event.kind === 'roz_followups_changed' && event.refined === true && event.version === 2) {
        setNote((current) => {
          const undo = current?.undo;
          if (!current || !undo || undo.action !== 'close' || undo.target.id !== event.id || undo.target.version !== 1)
            return current;
          return { ...current, undo: { ...undo, target: { ...undo.target, version: 2 } } };
        });
      }
      if (
        event.kind === 'roz_followups_changed' &&
        event.auto === true &&
        event.effect === 'created' &&
        typeof event.id === 'number' &&
        typeof event.version === 'number'
      ) {
        setNote({
          label: t('followupSaved'),
          undo: { target: { id: event.id, version: event.version }, action: 'close' },
        });
      }
      if (
        ['roz_thread_changed', 'roz_followups_changed', 'websocket_reconnected', 'roz_task_deleted', 'roz_task_event'].includes(
          String(event.kind),
        )
      )
        reload();
    },
  });
  useEffect(() => {
    const gen = generation.current;
    void refresh();
    return () => {
      generation.current = gen + 1;
      flight.current = undefined;
    };
  }, [refresh]);
  useEffect(() => {
    if (!data) return;
    const wake = Math.min(...data.items.filter((i) => i.state === 'snoozed').map((i) => i.snoozedUntil!));
    if (!Number.isFinite(wake)) return;
    const timer = setTimeout(refresh, Math.max(50, wake - data.serverNow + 10));
    return () => clearTimeout(timer);
  }, [data, refresh]);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(undefined), 8000);
    return () => clearTimeout(timer);
  }, [note]);
  const now = data?.serverNow ?? Date.now();
  const items = optimistic(data?.items ?? [], pending, now);
  const active = !!data && data.mode !== 'off';
  const show = useCallback(
    (id?: number) => {
      setSelected(id);
      setPanel(true);
      setPreview(undefined);
      setEditor(undefined);
      setPicker(undefined);
      void refresh();
    },
    [refresh],
  );
  const error = useCallback(() => setNote({ label: t('followupConflict') }), [t]);
  const submit = async (patch: Pending, target?: Target, reverse?: FollowupAction) => {
    if (locks.current.has(patch.key)) return;
    locks.current.set(patch.key, patch);
    const gen = generation.current;
    setPending((p) => [...p, patch]);
    const requestId = createClientToken();
    const send = async () =>
      readApiJson<FollowupReceipt>(
        await (target
          ? api.roz.changeFollowup(target.id, {
              requestId,
              version: target.version,
              action: patch.edit ? 'edit' : patch.action,
              until: patch.until,
              ...patch.edit,
            })
          : api.roz.createFollowup({ requestId, ...patch.capture, refine: patch.refine })),
      );
    try {
      let ack: FollowupReceipt;
      try {
        ack = await send();
      } catch (err) {
        if (gen !== generation.current || (err instanceof ApiRequestError && err.status !== 503)) throw err;
        ack = await send();
      }
      if (gen !== generation.current) return;
      // Undo uses the acknowledged version and can run even if the follow-up
      // refresh is slow. Pending overlays still disable ordinary repeat clicks.
      locks.current.delete(patch.key);
      const title = target?.title ?? patch.capture?.title;
      if (patch.edit) {
        setNote(undefined);
        return true;
      }
      if (ack.effect === 'existing') show(ack.id);
      else {
        const label =
          patch.action === 'close'
            ? t('followupClosed')
            : patch.action === 'snooze'
              ? t('followupLater')
              : patch.action
                ? t('followupRestored')
                : t('followupSaved');
        const until = (target?.snoozedUntil ?? 0) > now ? (target?.snoozedUntil ?? undefined) : undefined;
        setNote({ label, undo: reverse ? { target: { ...ack, title }, action: reverse, until } : undefined });
      }
      if (patch.capture) {
        setEditor(undefined);
        setPicker(undefined);
      }
    } catch (err) {
      if (gen !== generation.current) return;
      const apiError = err instanceof ApiRequestError ? err : undefined;
      if (apiError?.code === 'closed' && apiError.details && window.confirm(t('followupReopen'))) {
        void change(apiError.details as Target, 'reopen');
        setEditor(undefined);
      } else if (apiError?.code === 'capacity') setNote({ label: t('followupFull') });
      else if (apiError?.status === 400 && patch.edit) setNote({ label: t('followupInvalid') });
      else if (apiError?.status === 400 && patch.capture) {
        setEditor(patch.capture);
        setPanel(true);
        setNote({ label: t('followupInvalid') });
      } else error();
    } finally {
      if (gen === generation.current) {
        await refresh();
        if (locks.current.get(patch.key) === patch) locks.current.delete(patch.key);
        setPending((p) => p.filter((v) => v !== patch));
      }
    }
  };
  function change(target: Target, action: FollowupAction, until?: number, undo = false) {
    const reverse: FollowupAction =
      action === 'close' ? 'reopen' : action === 'snooze' ? 'resume' : action === 'resume' ? 'snooze' : 'close';
    if (locks.current.has(String(target.id))) return;
    if (undo) setNote(undefined);
    void submit({ key: String(target.id), id: target.id, action, until }, target, undo ? undefined : reverse);
  }
  function edit(target: Followup, title: string, point: string) {
    return submit({ key: String(target.id), id: target.id, edit: { title, point } }, target);
  }
  function save(capture: Capture, refine = false) {
    const key = anchorKey(capture.anchor);
    const existing = items.find((i) => anchorKey(i.anchor) === key);
    if (existing) {
      show(existing.id);
      return;
    }
    if (items.some((i) => normalize(i.title) === normalize(capture.title)) && !window.confirm(t('followupDuplicate')))
      return;
    void submit({ key, id: nextTemporaryId.current--, capture, refine }, undefined, 'close');
  }
  function capture(anchor: FollowupAnchor, body: string, title?: string, confirm = false) {
    const existing = items.find((i) => anchorKey(i.anchor) === anchorKey(anchor));
    if (existing) {
      show(existing.id);
      return;
    }
    const { review, ...values } = extractFollowup(body, title);
    if (review || confirm) {
      show();
      setEditor({ anchor, ...values });
    } else save({ anchor, ...values }, true);
  }
  // Native messages need a server-confirmed timeline id for either footer action.
  const resolving = useRef<AbortController>();
  useEffect(() => () => resolving.current?.abort(), [session]);
  async function resolve(role: string, body?: string, nativeId?: string, before?: number, choose?: Picker['choose'], missing?: () => void) {
    resolving.current?.abort();
    const controller = new AbortController();
    resolving.current = controller;
    const gen = generation.current;
    try {
      const match = body && Array.from(body).length <= 16384 ? body : undefined;
      const result = await readApiJson<FollowupResolution>(
        await api.roz.resolveFollowup({ session, role, body: match, before }, { signal: controller.signal }),
      );
      if (gen !== generation.current || controller.signal.aborted) return;
      const row = result.candidates[0];
      if (!row) {
        if (missing) return missing();
        error();
        return;
      }
      if (result.exact && match) {
        if (nativeId) setResolved((old) => new Map(old).set(nativeId, row.anchor));
        if (choose) choose(row.anchor.ref);
        else capture(row.anchor, match);
      } else {
        show();
        setPicker({ ...result, role, choose });
      }
    } catch (cause) {
      if (gen !== generation.current || controller.signal.aborted) return;
      if (missing && cause instanceof ApiRequestError && cause.status === 404) missing();
      else error();
    }
  }
  const togglePreview = (id: number) => {
    setSelected(id);
    setPreview(current => current?.id === id ? undefined : { id });
  };
  // A selection change, dismissal or owner switch invalidates the in-flight excerpt.
  useEffect(() => {
    if (!panel || !preview || preview.excerpt !== undefined) return;
    let current = true;
    void api.roz.followupSource(preview.id).then(readApiJson<FollowupSource>).then(source => {
      if (current) setPreview({ id: preview.id, excerpt: source.excerpt });
    }).catch(() => {
      if (!current) return;
      setPreview(undefined);
      error();
    });
    return () => { current = false; };
  }, [panel, preview, error]);

  const lookupInterrupted = useCallback(() => setNote({ label: t('followupInterrupted') }), [t]);
  const previewSource = useCallback((id: number, excerpt?: string) => {
    if (!excerpt) return error();
    show(id);
    setPreview({ id, excerpt, missed: true });
  }, [error, show]);

  const compose = useCallback(
    async (body: string) => {
      if (!draft) return null;
      const gen = generation.current;
      try {
        const latest = await snapshot();
        if (gen !== generation.current) return null;
        const current = latest.items.find((i) => i.id === draft.id);
        if (!current || current.version !== draft.version || draft.source.available !== current.source.available) {
          error();
          void refresh();
          return null;
        }
        const stripped = stripRozReplyPrefix(body);
        if (!stripped.trim()) {
          error();
          return null;
        }
        if (stripped !== body && !window.confirm(t('followupReplace'))) return null;
        return followupText(current, stripped);
      } catch {
        if (gen === generation.current) error();
        return null;
      }
    },
    [draft, error, refresh, t],
  );
  const subscribe = useOptionalWebSocket()?.subscribe;
  const dispatch = useCallback<NonNullable<NonNullable<ChatHostExtension['draftReference']>['dispatch']>>(
    (send) => {
      if (!subscribe) return Promise.resolve(false);
      const receipt = createClientToken();
      return new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          stop();
          if (!ok) error();
          resolve(ok);
        };
        const timeout = setTimeout(() => finish(false), 10000);
        const stop = subscribe((event) => {
          if (event.sessionId === session && event.kind === 'roz_followup_accepted' && event.receipt === receipt)
            finish(true);
        });
        try {
          if (send({ followupReceipt: receipt }) === false) finish(false);
        } catch {
          finish(false);
        }
      });
    },
    [session, subscribe, error],
  );
  const accepted = useCallback(() => {
    setDraft(value => value === draft ? undefined : value);
  }, [draft, setDraft]);
  function resume(item: Followup) {
    if (draft && draft.id !== item.id && !window.confirm(t('followupReplace'))) return;
    setDraft({ ...item });
    setPanel(false);
  }
  return {
    active,
    mode: data?.mode,
    session,
    failed,
    refresh,
    items,
    now,
    note,
    change,
    show,
    panel,
    setPanel,
    selected,
    capture,
    editor,
    edit,
    save,
    picker,
    resolve,
    resolved,
    preview,
    togglePreview,
    previewSource,
    lookupInterrupted,
    resume,
    draft,
    compose,
    dispatch,
    accepted,
    busy: (item: Followup) => item.id < 0 || pending.some((patch) => patch.id === item.id),
  };
}
