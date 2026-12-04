import { createContext } from 'react';

import type { AgentExecution } from '@shared/personal-agent';

type AssistantComposerExecution = AgentExecution & {
  initialTitle?: string;
  updateDefaults: (patch: Partial<Pick<AgentExecution, 'model' | 'effort' | 'permissionMode'>>) => void;
};

/** Allows the embedded chat to display and change the assistant's execution defaults. */
export const AssistantExecutionContext = createContext<AssistantComposerExecution | undefined>(undefined);
