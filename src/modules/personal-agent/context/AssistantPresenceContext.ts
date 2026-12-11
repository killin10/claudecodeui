import { createContext, useContext } from 'react';

/** Read-only view for assistant entries; importing it must not initialize the workspace provider. */
export const AssistantPresenceContext = createContext({ mainSessionRunning: false, unread: false });

export const useMainPresence = () => useContext(AssistantPresenceContext);
