import { createContext, useContext } from 'react';

/** Binds embedded workspace controls to the assistant header and coordinates the two side panels. */
export const AssistantWorkspaceContext = createContext<{
  toolbar: HTMLElement | null;
  unread: boolean;
  selected: string | null;
  observe?: (id: string) => void;
  close: () => void;
} | null>(null);

export const useAssistantWorkspace = () => useContext(AssistantWorkspaceContext);
