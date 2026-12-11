import { createContext, useContext } from 'react';

/** Read-only view for Roz entries; importing it must not initialize the workspace provider. */
export const RozPresenceContext = createContext({ mainSessionRunning: false, unread: false });

export const useMainPresence = () => useContext(RozPresenceContext);
