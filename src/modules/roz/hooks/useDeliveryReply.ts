import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { formatRozTaskReplyPrefix } from '@/modules/roz/RozTaskEventCard';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ChatAssistantReply } from '@/shared/types';
import { createClientToken } from '@/shared/utils';
import type { RozTaskEvent } from '@shared/roz';

type Outcome = 'accepted' | 'stepExpired' | 'choiceFailed' | 'stepBusy' | 'stepUnknown' | 'cancelled';

type Attempt = { finish?: (result: Outcome) => void };

/** RozPage keys this bridge by owner, thread and binding. Cards can unmount while a receipt is pending. */
export function useDeliveryReply(session: string, refreshEvents: () => void, refreshArchive: () => void) {
  const socket = useOptionalWebSocket();
  const subscribe = socket?.subscribe;
  const connected = socket?.isConnected;
  // One synchronous lock per bridge, including the gap before the composer writes to the socket.
  const pending = useRef<Attempt | null>(null);
  // The selected card shows progress, while every other card is locked.
  const [sending, setSending] = useState<number>();
  // Keep failures visible even when revalidation removes the clicked suggestion.
  const [error, setError] = useState('');
  useLayoutEffect(() => () => {
    pending.current?.finish?.('cancelled');
    pending.current = null;
  }, [session]);
  useLayoutEffect(() => {
    if (!connected) pending.current?.finish?.('stepUnknown');
  }, [connected]);

  const sendStep = useCallback(async (event: RozTaskEvent, text: string, sendText: ChatAssistantReply['sendText'], reload?: () => void) => {
    if (!subscribe || !connected || pending.current) return;
    const receipt = createClientToken();
    const attempt: Attempt = {};
    pending.current = attempt;
    setSending(event.id);
    setError('');
    let failure = 'choiceFailed';
    const dispatch = (send: () => unknown, onAccepted: () => void) => new Promise<void>(resolve => {
      if (pending.current !== attempt) return resolve();
      const finish = (outcome: Outcome) => {
        if (!attempt.finish) return;
        delete attempt.finish;
        clearTimeout(timer);
        stop();
        failure = outcome;
        // Apply acceptance in frame order, before a same-tick complete can clear activity.
        if (outcome === 'accepted') onAccepted();
        resolve();
      };
      attempt.finish = finish;
      const timer = setTimeout(() => finish('stepUnknown'), 10_000);
      const stop = subscribe(frame => {
        if (frame.kind === 'websocket_reconnected') return finish('stepUnknown');
        if (frame.sessionId !== session) return;
        if (frame.kind === 'protocol_error' && frame.code === 'RUN_IN_PROGRESS') {
          if (!frame.receipt || (frame.receipt === receipt && frame.rozDeliveryReplyId === event.id)) finish('stepBusy');
          return;
        }
        if (frame.kind === 'complete') return finish('stepUnknown');
        if (frame.receipt !== receipt || frame.rozDeliveryReplyId !== event.id) return;
        if (frame.kind === 'roz_delivery_reply_rejected') finish(frame.reason === 'expired' ? 'stepExpired' : 'choiceFailed');
        if (frame.kind === 'roz_message_reply_accepted' && typeof frame.eventId === 'number' && frame.eventId > event.id) finish('accepted');
      });
      try {
        if (send() === false) finish('choiceFailed');
      } catch {
        finish('choiceFailed');
      }
    });
    const result = await sendText(formatRozTaskReplyPrefix(event.id, event.title) + text,
      { rozDeliveryReplyId: event.id, receipt }, dispatch).catch(() => 'failed');
    if (pending.current !== attempt) return;
    pending.current = null;
    setSending(undefined);
    if (result === 'sent') return;
    if (result === 'draft') return setError('choiceDraft');
    setError(failure);
    refreshEvents();
    if (failure === 'stepUnknown') {
      refreshArchive();
      reload?.();
    }
  }, [connected, refreshArchive, refreshEvents, session, subscribe]);
  return { sendStep, sending, error, dismiss: () => setError('') };
}
