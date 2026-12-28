import { useCallback, useMemo, useState } from 'react';

import { ReplyHeader } from '@/modules/roz/MessageReplyHeader';
import { MessageFollowup } from '@/modules/roz/FollowupsPanel';
import { stripRozReplyPrefix } from '@/shared/utils';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';
import { rozReplyBody, rozTurnKey, type RozMessageReply, type RozNativeTurn } from '@shared/roz';

/** RozPage outlives the keyed chat bridges. A late queue receipt must clear only its own draft. */
export function useReplyDrafts(scope: string) {
  // Keep pending references separate from plain draft text, which may be synced to another device.
  const [drafts, setDrafts] = useState(new Map<string, RozMessageReply>());
  const draft = drafts.get(scope);
  const select = useCallback((target?: RozMessageReply) => {
    setDrafts(previous => {
      if (!target && previous.get(scope) !== draft) return previous;
      const next = new Map(previous);
      if (target) next.set(scope, target);
      else next.delete(scope);
      return next;
    });
  }, [scope, draft]);
  return { draft, select };
}

function nativeIndex(rows?: RozNativeTurn[]) {
  const index = new Map<string, RozNativeTurn[]>();
  for (const row of rows ?? []) {
    const key = row.role + row.key;
    const bucket = index.get(key) ?? [];
    bucket.push(row);
    index.set(key, bucket);
  }
  return (message: ChatMessage) => {
    if (message.hostEvent || !message.content || String(message.id).startsWith('local_')) return;
    const candidates = index.get(message.type + rozTurnKey(message.content));
    if (!candidates) return;
    const time = new Date(message.timestamp).getTime();
    let distance = Infinity;
    let nearest: RozNativeTurn | undefined;
    for (const candidate of candidates) {
      const delta = Math.abs(candidate.time - time);
      if (delta === distance) nearest = undefined;
      if (delta < distance) {
        nearest = candidate;
        distance = delta;
      }
    }
    // Do not attach an old "ok" header to a new message before its run has settled.
    return message.type === 'user' && distance > 5 * 60_000 ? undefined : nearest;
  };
}

/** The Roz chat bridge supplies Chat only generic reference metadata, headers and footer actions. */
export function useMessageReply(
  session: string, author: string, { draft, select }: ReturnType<typeof useReplyDrafts>,
  native: RozNativeTurn[] | undefined, followup: ChatHostExtension['draftReference'],
) {
  const find = useMemo(() => nativeIndex(native), [native]);
  const reply = useCallback((message: ChatMessage) => {
    followup?.accepted();
    select({
      session, body: rozReplyBody(message.content!), time: new Date(message.timestamp).getTime(),
      ...(message.hostEvent ? { entryId: Number(message.hostEvent.id) }
        : typeof message.id === 'string' && { nativeId: message.id }),
    });
  }, [session, select, followup]);
  const messageAction = useCallback((message: ChatMessage) =>
    <MessageFollowup message={message} onReply={reply} savedRef={find(message)?.id} />, [reply, find]);
  const messageHeader = useCallback((message: ChatMessage) => {
    const target = (message.hostReference?.rozMessageReply as RozMessageReply | undefined) ?? find(message)?.reply;
    return target ? <ReplyHeader target={target} author={author} /> : null;
  }, [author, find]);
  const restoreReference = useCallback((options?: Record<string, unknown>) => {
    const target = options?.rozMessageReply as RozMessageReply | undefined;
    if (target?.session === session && typeof target.body === 'string') {
      followup?.accepted();
      select(target);
    }
  }, [session, select, followup]);
  const draftReference = useMemo<ChatHostExtension['draftReference']>(() => {
    if (!draft) return followup;
    const clear = () => select();
    return {
      session, options: { rozMessageReply: draft }, accepted: clear,
      removePrefix: stripRozReplyPrefix,
      compose: async body => body,
      bar: <ReplyHeader target={draft} author={author} cancel={clear} />,
    };
  }, [author, session, draft, select, followup]);
  return { messageAction, messageHeader, draftReference, restoreReference };
}
