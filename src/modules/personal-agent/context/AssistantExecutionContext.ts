import { createContext } from 'react';

import type { AgentExecution } from '@shared/personal-agent';

type AssistantComposerExecution = AgentExecution & {
  initialTitle?: string;
  updateDefaults: (patch: Partial<Pick<AgentExecution, 'model' | 'effort' | 'permissionMode'>>) => void;
};

/**
 * Provided by `AssistantPage` when rendering the embedded personal-agent chat so
 * `WorkspaceTitle` and `useTaskEvents` can detect the active assistant session
 * and read or update its execution defaults.
 */
export const AssistantExecutionContext = createContext<AssistantComposerExecution | undefined>(undefined);
