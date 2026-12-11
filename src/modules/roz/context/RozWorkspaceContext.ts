import { createContext, useContext } from 'react';

/** Binds embedded workspace controls to the assistant header and coordinates the two side panels. */
export const RozWorkspaceContext = createContext<{
  toolbar: HTMLElement | null;
  unread: boolean;
  selected: string | null;
  observe?: (id: string) => void;
  close: () => void;
} | null>(null);

export const useRozWorkspace = () => useContext(RozWorkspaceContext);
