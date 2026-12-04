import { createContext } from 'react';

import type { AgentExecution } from '@shared/personal-agent';

/** The embedded chat composer links its effective configuration back to the assistant's settings tab. */
export const AssistantExecutionContext = createContext<(AgentExecution & { initialTitle?: string }) | undefined>(undefined);
