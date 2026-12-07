import { createContext, type ReactNode } from 'react';

import type { ChatMessage, LLMProvider } from '@/shared/types';

/** Execution defaults supplied by an embedding host (such as the personal assistant). */
export type ChatExecutionOverride = {
  provider: LLMProvider;
  model: string;
  effort: string;
  permissionMode: string;
  initialTitle?: string;
  updateDefaults: (patch: Partial<Pick<ChatExecutionOverride, 'model' | 'effort' | 'permissionMode'>>) => void;
};

/** Optional pending composer text transform requested by an embedding host (e.g. deep-linked reply). */
export type ChatHostComposerTransform = {
  id: string;
  apply: (current: string) => string;
};

/** Generic host-extension contract allowing outer feature modules to extend Chat without reverse imports. */
export type ChatHostExtension = {
  execution?: ChatExecutionOverride;
  timelineEvents?: ChatMessage[];
  renderTimelineEvent?: (
    message: ChatMessage,
    helpers: {
      onFileOpen?: (filePath: string) => void;
      quoteIntoComposer: (transform: (current: string) => string) => void;
    },
  ) => ReactNode;
  pendingComposerTransform?: ChatHostComposerTransform | null;
  onComposerTransformApplied?: (id: string) => void;
};

/**
 * Provided by embedding host modules (such as `personal-agent`) so `chat` can
 * honor host-managed execution defaults and render synthetic timeline entries
 * without importing feature-specific modules.
 */
export const ChatHostExtensionContext = createContext<ChatHostExtension | undefined>(undefined);
