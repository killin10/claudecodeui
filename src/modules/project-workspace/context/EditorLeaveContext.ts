import { createContext } from 'react';

/** Both eager sidebar selection and router-only navigation must ask the mounted editor first. */
export const EditorLeaveContext = createContext<{
  register: (guard: () => boolean) => () => void;
  confirm: () => boolean;
} | null>(null);
