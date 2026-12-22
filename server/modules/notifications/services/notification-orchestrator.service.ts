// @ts-expect-error web-push ships without TypeScript declarations.
import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';

import { isNotificationPath } from '../../../../shared/notificationPath.js';

type Preferences = ReturnType<typeof notificationPreferencesDb.getPreferences>;
type NotificationEvent = {
  provider: string;
  sessionId?: string | null;
  code: string;
  kind?: string;
  severity?: string;
  requiresUserAction?: boolean;
  dedupeKey?: string | null;
  createdAt?: string;
  meta?: {
    sessionName?: string | null;
    message?: string;
    toolName?: string;
    stopReason?: string;
    error?: string;
    urlPath?: string;
    taskId?: string;
    eventId?: number;
    rozEventKind?: 'question' | 'delivery' | 'issue';
  };
};
type RunNotice = {
  userId?: string | number | null;
  provider: string;
  sessionId?: string | null;
  sessionName?: string | null;
};

const KIND_TO_PREF_KEY: Record<string, keyof Preferences['events']> = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  system: 'System'
};

const recentEventKeys = new Map<string, number>();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences: Preferences, event: NotificationEvent) {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind ?? ''];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function isDuplicate(event: NotificationEvent) {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

/** Providers, Settings and Roz normalize notices before channel selection. */
export function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false
}: NotificationEvent) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error: unknown) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName: unknown) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row: { provider: string } | null, provider: string) {
  return row && (!provider || row.provider === provider);
}

function resolveSessionRow(sessionId: string, provider: string) {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event: NotificationEvent) {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event: NotificationEvent) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

// Roz registers at startup so generic notifications need not load the agent runtime.
type SessionResolver<T> = (owner: number, session: string, provider: string) => T;
let rozTitleResolver: SessionResolver<string | null> | undefined;
let rozTaskSession: SessionResolver<boolean> | undefined;

/** Roz registers its background session policy separately from main-session naming. */
export function registerRozTaskSessionResolver(resolve: SessionResolver<boolean>) {
  rozTaskSession = resolve;
}

/** Used by Roz to substitute an owner's current identity for generated main-session titles. */
export function registerRozNotificationTitleResolver(resolve: SessionResolver<string | null>) {
  rozTitleResolver = resolve;
}

/** Builds the shared Web Push and Desktop payload, resolving Roz titles for the recipient. */
export function buildNotificationPayload(event: NotificationEvent, owner?: number) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP: Record<string, string> = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const rozTitle = owner && normalizedEvent.sessionId
    ? rozTitleResolver?.(owner, normalizedEvent.sessionId, normalizedEvent.provider)
    : null;
  const { urlPath, rozEventKind, taskId, eventId } = normalizedEvent.meta ?? {};
  const path = isNotificationPath(urlPath) ? urlPath : rozTitle ? '/roz' : undefined;
  const taskEvent = rozEventKind && normalizedEvent.code === 'roz.' + rozEventKind && taskId && eventId
    ? { taskId, eventId, rozEventKind } : null;
  // Task titles are already bounded at creation. Do not slice them at a UTF-16 boundary.
  const sessionName = taskEvent ? normalizedEvent.meta?.sessionName?.replace(/\s+/g, ' ').trim() || null
    : rozTitle ?? resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: taskEvent ? normalizedEvent.meta?.message || message : `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      ...(path && { urlPath: path }),
      ...taskEvent,
      tag: taskEvent ? `roz:${taskId}:${rozEventKind}:${eventId}`
        : `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

function sendWebPushPayload(userId: number, payload: ReturnType<typeof buildNotificationPayload>) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const statusCode = result.reason?.statusCode;
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(subscriptions[index].endpoint);
        }
      }
    });
  });
}

const notificationChannels: Array<{
  id: string;
  isEnabled: (preferences: Preferences) => boolean;
  bypassesDedupe?: boolean;
  send: (input: { userId: number; event: NotificationEvent; payload: ReturnType<typeof buildNotificationPayload> }) => unknown;
}> = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    // The dedupe window keeps a person from being pinged twice, but it also
    // swallows a second run of the same session that ends the same way within
    // 20 s. Each run reports its end once at the source, and receivers dedupe
    // on the event id, so every run is sent.
    bypassesDedupe: true,
    send: ({ userId, event }) => webhookNotificationsService.sendForEvent({ userId, event })
  }
];

const lifecycleCodes = new Set(['run.stopped', 'run.background_completed', 'run.failed']);

/** Dispatches provider, Settings and Roz events according to the recipient's preferences. */
export function notifyUserIfEnabled(input: { userId?: number | string | null; event: unknown }) {
  const userId = Number(input.userId);
  const event = input.event as NotificationEvent;
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    return;
  }
  // Only mute user-facing lifecycle notices. Webhook consumers still get every run.
  const muted = normalizedEvent.sessionId && lifecycleCodes.has(normalizedEvent.code)
    && rozTaskSession?.(userId, normalizedEvent.sessionId, normalizedEvent.provider);
  const duplicate = !muted && isDuplicate(normalizedEvent);

  const payload = buildNotificationPayload(normalizedEvent, userId);
  for (const channel of notificationChannels) {
    if ((muted && channel.id !== 'webhook') || (duplicate && !channel.bypassesDedupe) || !channel.isEnabled(preferences)) {
      continue;
    }
    Promise.resolve(channel.send({ userId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/** Provider adapters report a completed or stopped run. */
export function notifyRunStopped({ userId, provider, sessionId = null, stopReason = 'completed', sessionName = null }: RunNotice & { stopReason?: string }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window (on the
 * channels that dedupe; the webhook sends each).
 */
export function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null }: RunNotice) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info'
    })
  });
}

/** Provider adapters and the WebSocket gateway report a failed run without copying its message into webhooks. */
export function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null }: RunNotice & { error: unknown }) {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}
