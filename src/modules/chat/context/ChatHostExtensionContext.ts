import { createContext } from 'react';

import type { ChatHostExtension } from '@/shared/types';

/**
 * Provided by embedding host modules (such as `personal-agent`) so `chat` can
 * honor host-managed execution defaults and render synthetic timeline entries
 * without importing feature-specific modules.
 */
export const ChatHostExtensionContext = createContext<ChatHostExtension | undefined>(undefined);
