import { useCallback, useState } from 'react';

import type { PermissionPanelProps } from '@/shared/types';

/** Keep both question panels locked until resolution or a fresh permission_request (even an identical error). */
export function usePermissionPanelDecision({ request, onDecision }: PermissionPanelProps) {
  const context = request.context as { waitForResolution?: boolean; validationError?: string } | undefined;
  // Realtime retries replace the request object but preserve the panel key and its draft answers.
  const [submitted, setSubmitted] = useState<PermissionPanelProps['request'] | null>(null);
  const pending = submitted === request;
  const decide = useCallback((decision: Parameters<typeof onDecision>[1]) => {
    if (pending) return;
    if (context?.waitForResolution) setSubmitted(request);
    onDecision(request.requestId, decision);
  }, [context?.waitForResolution, onDecision, pending, request]);

  return { pending, decide, validationError: pending ? undefined : context?.validationError };
}
