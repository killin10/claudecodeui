import { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot } from 'lucide-react';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { PROVIDER_DISPLAY_NAMES } from '@/shared/constants';
import type { ChatMessage, LLMProvider } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';

/** Chat's MessageComponent and ToolGroupContainer share the same visible turn author. */
export function MessageAuthorHeader({ message, provider }: { message: ChatMessage; provider: string }) {
  const { t } = useTranslation('chat');
  const hostAuthor = useContext(ChatHostExtensionContext)?.assistantAuthorLabel;

  return (
    <div className="mb-2 flex items-center space-x-3">
      {message.type === 'error' ? (
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-red-600 text-sm text-white">
          !
        </div>
      ) : message.type === 'tool' ? (
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-gray-600 text-sm text-white dark:bg-gray-700">
          🔧
        </div>
      ) : (
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
          {message.hostEvent && !provider ? <Bot className="h-full w-full" /> : <LLMProviderLogo provider={provider} className="h-full w-full" />}
        </div>
      )}
      <div className="text-sm font-medium text-gray-900 dark:text-white">
        {message.type === 'error'
          ? t('messageTypes.error')
          : message.type === 'tool'
            ? t('messageTypes.tool')
            : message.hostEvent?.authorLabel ?? hostAuthor ?? t(`messageTypes.${provider || 'claude'}`, {
              defaultValue: PROVIDER_DISPLAY_NAMES[(provider || 'claude') as LLMProvider] ?? provider,
            })}
      </div>
    </div>
  );
}
