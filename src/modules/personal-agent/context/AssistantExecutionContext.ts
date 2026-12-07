import { createContext } from 'react';

import type { AgentExecution } from '@shared/personal-agent';

type AssistantComposerExecution = AgentExecution & {
  initialTitle?: string;
  updateDefaults: (patch: Partial<Pick<AgentExecution, 'model' | 'effort' | 'permissionMode'>>) => void;
};

/**
 * Provided by `project-workspace` (`ProjectMainRegion`) when rendering the
 * embedded personal-agent chat so `chat`, `project-workspace`, and `personal-agent`
 * hooks can read and update the assistant's execution defaults.
 */
export const AssistantExecutionContext = createContext<AssistantComposerExecution | undefined>(undefined);
