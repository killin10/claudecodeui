import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/modules/auth';
import { normalizeRozEventHash, parseRozReplyEventId } from '@/modules/roz/utils/rozNavigation';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { api, readApiJson } from '@/shared/api';
import { ROZ_THREAD_ID } from '@/shared/constants';
import { createClientToken } from '@/shared/utils';
import type { RozWorkspaceSelection, ChatExecutionOverride, Project, ServerEvent } from '@/shared/types';
import type { RozEventLocation, RozExecution, RozThreadDetail } from '@shared/roz';

type OpenedSession = {
  sessionId: string;
  execution: RozExecution;
  initialTitle?: string;
  details: { project: Project | null; summary: string; createdAt: string | null; lastActivity: string | null };
};

type RozSessionBinding =
  | {
    ready: false;
    id: string;
    selection?: RozWorkspaceSelection;
    execution?: ChatExecutionOverride;
    error: string;
  }
  | {
    ready: true;
    id: string;
    selection: RozWorkspaceSelection;
    execution: ChatExecutionOverride;
    error: string;
  };

type RozSessionState = RozSessionBinding & {
  displayName: string; retry: () => void; thread?: RozThreadDetail; threadId?: string; invalidRestore?: string;
};

const empty: RozSessionBinding = { ready: false, id: '', error: '' };

/** Legacy anchors have no thread. Resolve before opening a binding or applying a reply transform. */
function useThreadRoute(open: boolean, owner: string, attempt: number) {
  const { key, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const ids = new URLSearchParams(search).getAll('thread');
  const invalid = ids.length > 1 || (ids.length === 1 && !ROZ_THREAD_ID.test(ids[0]));
  const event = open && !ids.length
    ? parseRozReplyEventId(hash) ?? Number(/^#roz-event-(\d+)$/.exec(normalizeRozEventHash(hash))?.[1]) : 0;
  const visit = event ? owner + ':' + key : '';
  // Resolve by visit rather than event number: back/forward can revisit the same event.
  const [location, setLocation] = useState<{ visit: string; failed: boolean }>();
  useEffect(() => {
    if (!visit) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    void api.roz.eventLocation(event, { signal }).then(readApiJson<RozEventLocation>).then(row => {
      if (signal.aborted) return;
      if (row.eventId !== event || (row.threadId !== null && !ROZ_THREAD_ID.test(row.threadId))) throw new Error();
      if (row.threadId) navigate({ search: '?thread=' + row.threadId, hash }, { replace: true, state });
      else setLocation({ visit, failed: false });
    }).catch(() => { if (!controller.signal.aborted) setLocation({ visit, failed: true }); });
    return () => controller.abort();
  }, [visit, event, navigate, state, hash, attempt]);
  return {
    id: ids[0], invalid: invalid || Boolean(visit && location?.visit === visit && location.failed),
    locating: Boolean(visit && location?.visit !== visit),
  };
}

const markNotReady = (previous: RozSessionBinding, error = ''): RozSessionBinding => ({
  ready: false,
  id: previous.id,
  selection: previous.selection,
  execution: previous.execution,
  error,
});

const withBindingError = (previous: RozSessionBinding, error: string): RozSessionBinding => (
  previous.ready ? { ...previous, error } : { ...previous, error }
);

/** Used by project-workspace/ProjectWorkspaceRoute to supply the Roz session binding without replacing the active tab URL. */
export function useRozSession(
  open: boolean,
  subscribe: (listener: (event: ServerEvent) => void) => () => void,
): RozSessionState {
  const { t } = useTranslation('common');
  const { displayName } = useRozOverview();
  // Keep the last id mounted while another tab is open. Recheck it before enabling input
  // on return, since a model change in Settings may have allocated a different binding.
  // Discriminated on `ready`: when true, `id` (non-empty), `selection`, and `execution` are always defined.
  const [binding, setBinding] = useState<RozSessionBinding>(empty);
  // Monotonic trigger incremented on manual retry, focus, or settings-change events to re-open the binding.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const { user } = useAuth();
  const owner = String(user?.id ?? user?.username ?? '');
  const route = useThreadRoute(open, owner, attempt);
  // Tasks and Settings keep the last conversation mounted. A different owner or
  // query invalidates its selection synchronously, before any effects can run.
  const [scope, setScope] = useState({ owner, id: route.id });
  const threadId = open ? route.id : scope.id;
  const invalid = open && route.invalid;
  // The detail doubles as the archive gate. Never open a provider for a read-only thread.
  const [thread, setThread] = useState<RozThreadDetail>();
  if (scope.owner !== owner || scope.id !== threadId || (invalid && (binding.id || thread))) {
    setScope({ owner, id: threadId });
    setBinding(empty);
    setThread(undefined);
  }
  const { key, state } = useLocation();
  const navigation = useNavigationType();
  const restore = useRef<string>();
  // Only the first detail resolution of a fresh entry click may redirect. POP includes reload.
  const [failedVisit, setFailedVisit] = useState<string>();
  const intent = state?.rozRestore;
  const visit = open && !invalid && navigation !== 'POP' && owner && intent?.owner === owner
    && threadId && intent.target === threadId ? JSON.stringify([key, owner, threadId]) : undefined;
  useLayoutEffect(() => {
    restore.current = visit;
  }, [visit]);
  // A same-address click on an already open conversation must not arm the next revalidation.
  useLayoutEffect(() => {
    if (binding.ready) restore.current = undefined;
  }, [binding.ready, visit]);
  const invalidRestore = visit && failedVisit === visit ? threadId : undefined;

  // A menu pick must finish saving before the workspace accepts the next message.
  const savingDefaults = useRef<AbortController>();
  // Retain idempotency only across retries of one conversation's defaults patch.
  const pendingDefaultsTokenRef = useRef<{ key: string; token: string } | null>(null);
  useEffect(() => () => {
    savingDefaults.current?.abort();
    savingDefaults.current = undefined;
    pendingDefaultsTokenRef.current = null;
  }, [owner, threadId]);

  const updateDefaults = useCallback<ChatExecutionOverride['updateDefaults']>(async (patch) => {
    if (savingDefaults.current) return false;
    const controller = new AbortController();
    savingDefaults.current = controller;
    setBinding((previous) => markNotReady(previous));
    const patchKey = JSON.stringify({
      model: patch.model,
      effort: patch.effort,
      permissionMode: patch.permissionMode,
    });
    if (pendingDefaultsTokenRef.current?.key !== patchKey) {
      pendingDefaultsTokenRef.current = { key: patchKey, token: createClientToken() };
    }
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    try {
      await readApiJson(
        await api.roz.saveSettings(
          { ...patch, requestId: pendingDefaultsTokenRef.current.token },
          { signal: controller.signal },
        ),
      );
      if (savingDefaults.current !== controller) return false;
      pendingDefaultsTokenRef.current = null;
      retry();
      return true;
    } catch (cause) {
      if (savingDefaults.current !== controller) return false;
      setBinding((previous) =>
        markNotReady(
          previous,
          controller.signal.aborted ? t('messages.networkError') : (cause as Error).message,
        ),
      );
      return false;
    } finally {
      window.clearTimeout(timeout);
      if (savingDefaults.current === controller) savingDefaults.current = undefined;
    }
  }, [retry, t]);

  const bindEnabled = open && (!route.locating || binding.ready);
  useEffect(() => {
    if (invalid) return;
    if (!bindEnabled) {
      setBinding((previous) =>
        previous.ready || previous.error ? markNotReady(previous) : previous,
      );
      return;
    }
    // Keep the live chat mounted during background revalidation (focus / WS sync);
    // only clear error without flashing a full loading screen if a session is already ready.
    setBinding((previous) => (previous.error ? withBindingError(previous, '') : previous));
    let current = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    const { signal } = controller;
    async function bind() {
      if (threadId) {
        const pending = restore.current;
        const response = await api.roz.thread(threadId, { signal });
        if (!current || signal.aborted) throw new Error();
        if (response.status === 404 && pending && pending === restore.current) {
          setFailedVisit(pending);
          restore.current = undefined;
          return;
        }
        const detail = await readApiJson<RozThreadDetail>(response);
        if (!current || signal.aborted) throw new Error();
        if (detail.id !== threadId) throw new Error(t('messages.notFound'));
        const restoring = pending && pending === restore.current;
        restore.current = undefined;
        if (detail.archivedAt && restoring) {
          setFailedVisit(pending);
          return;
        }
        setThread(detail);
        if (detail.archivedAt) {
          setBinding(empty);
          return;
        }
      }
      const response = await api.roz.openSession({ threadId, signal });
      return readApiJson<OpenedSession>(response);
    }
    void bind()
      .then(result => {
        if (!result) return;
        const { sessionId, execution, initialTitle, details } = result;
        if (!current || savingDefaults.current) return;
        const project = details?.project;
        if (!sessionId || !project?.projectId || !execution?.provider) {
          throw new Error(t('messages.notFound'));
        }
        const session = {
          id: sessionId,
          summary: details.summary,
          createdAt: details.createdAt ?? undefined,
          lastActivity: details.lastActivity ?? undefined,
          __provider: execution.provider,
          __projectId: project.projectId,
        };
        setBinding((previous) => {
          // Preserve object identities on no-op focus revalidation so chat contexts do not churn.
          if (
            previous.ready &&
            !previous.error &&
            previous.id === sessionId &&
            previous.selection.project.projectId === project.projectId &&
            previous.selection.session.summary === session.summary &&
            previous.execution.provider === execution.provider &&
            previous.execution.model === execution.model &&
            previous.execution.effort === execution.effort &&
            previous.execution.permissionMode === execution.permissionMode &&
            previous.execution.initialTitle === initialTitle
          ) {
            return previous;
          }
          return {
            id: sessionId,
            selection: { project, session },
            execution: { ...execution, initialTitle, updateDefaults },
            ready: true,
            error: '',
          };
        });
      })
      .catch((cause: Error) => {
        if (!current || savingDefaults.current) return;
        restore.current = undefined;
        const message = controller.signal.aborted || cause instanceof TypeError
          ? t('messages.networkError')
          : cause.message;
        setBinding(previous => threadId ? { ...empty, error: message } : withBindingError(previous, message));
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      current = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [bindEnabled, owner, threadId, invalid, attempt, t, updateDefaults]);

  useEffect(() => {
    if (!open) return;
    const unsubscribe = subscribe((event) => {
      if (event.kind === 'websocket_reconnected' || (event.kind === 'roz_settings_changed' && event.executionChanged !== false)) retry();
      if (event.threadId === (threadId ?? null) && (event.kind === 'roz_thread_changed' || event.kind === 'roz_session_bound')) {
        if (event.change === 'archive' || event.kind === 'roz_session_bound') setBinding(empty);
        retry();
      }
      if (threadId && (event.kind === 'roz_followups_changed' || event.kind === 'roz_task_deleted')) retry();
    });
    window.addEventListener('focus', retry);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', retry);
    };
  }, [open, retry, subscribe, threadId]);

  return useMemo<RozSessionState>(() => {
    const base = { retry, displayName, threadId, invalidRestore };
    if (invalid) return { ...base, ...empty, error: t('messages.notFound') };
    if (route.locating) return { ...base, ...markNotReady(binding) };
    const state = { ...binding, ...base, thread };
    return binding.execution
      ? { ...state, execution: { ...binding.execution, displayTitle: displayName } }
      : state;
  }, [binding, retry, displayName, thread, threadId, route.locating, invalid, invalidRestore, t]);
}
