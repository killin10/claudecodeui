import type { HTMLAttributes, ReactNode, RefObject } from 'react';

/** Both native and managed session transcripts scroll independently of the composer. */
export function TranscriptViewport({
  viewportRef,
  className = '',
  toolbar,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  viewportRef: RefObject<HTMLDivElement>;
  toolbar?: ReactNode;
}) {
  return (
    <div
      ref={viewportRef}
      className={
        'chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ' +
        className
      }
      {...props}
    >
      {toolbar}
      <div className="chat-content-width mx-auto w-full space-y-3 px-2 sm:space-y-4 sm:px-4">{children}</div>
    </div>
  );
}
