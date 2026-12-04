import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';

import { TranscriptViewport } from '@/modules/chat/transcript/TranscriptViewport';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';

/** Common conversation page used by ChatInterface for native and server-managed sessions. */
export function SessionChatLayout({ children }: { children: ReactNode }) {
  return <div className="flex h-full min-h-0 flex-1 flex-col">{children}</div>;
}

/** Managed sessions supply their durable timeline and the composer for their submission API. */
export type ManagedSessionChatProps = {
  conversation: { id: number; type: string; content: string; card?: ReactNode }[];
  pending: boolean;
  notice: ReactNode;
  composer: ReactNode;
  reply?: string;
};

export function ManagedSessionChat({
  conversation,
  pending,
  notice,
  composer,
  reply,
}: ManagedSessionChatProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const createDiff = useMemo(() => createCachedDiffCalculator(), []);
  const last = conversation.at(-1)?.id;
  useLayoutEffect(() => {
    const pane = viewport.current;
    if (following.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [last, pending, reply]);
  return (
    <SessionChatLayout>
      <TranscriptViewport
        viewportRef={viewport}
        className="pb-3 sm:pb-4"
        onScroll={(event) => {
          const pane = event.currentTarget;
          following.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 64;
        }}
      >
        {notice && (
          <div role="status" className="text-sm text-muted-foreground">
            {notice}
          </div>
        )}
        {conversation.map((row, i) => (
          <div key={row.id}>
            {row.card ?? (
              <MessageComponent
                message={{ type: row.type, content: row.content, timestamp: '' }}
                prevMessage={
                  i && !conversation[i - 1].card ? { ...conversation[i - 1], timestamp: '' } : null
                }
                provider="opencode"
                createDiff={createDiff}
              />
            )}
          </div>
        ))}
        {reply && (
          <MessageComponent
            message={{ type: 'assistant', content: reply, isStreaming: true, timestamp: '' }}
            prevMessage={null}
            provider="opencode"
            createDiff={createDiff}
          />
        )}
        {pending && (
          <div role="status" className="text-sm text-muted-foreground">
            助理正在处理…
          </div>
        )}
      </TranscriptViewport>
      <div className="chat-composer-shell relative shrink-0 px-2 pb-2 sm:px-4 sm:pb-4 md:pb-6">
        <div className="chat-content-width mx-auto">{composer}</div>
      </div>
    </SessionChatLayout>
  );
}
