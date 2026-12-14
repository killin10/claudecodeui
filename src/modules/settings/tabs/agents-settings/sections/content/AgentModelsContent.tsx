import { useTranslation } from 'react-i18next';
import { useProviderModelLibrary } from '@/shared/hooks/useProviderModelLibrary';
import type { LLMProvider } from '@/shared/types';
import ModelLibraryPanel from '@/shared/ui/ModelLibraryPanel';

/** Settings loads only the outer agent's library; the chat dialog keeps its own selector. */
export function AgentModelsContent({ provider }: { provider: LLMProvider }) {
  const { t } = useTranslation();
  const { catalog, error, actions, providerModelCatalog } = useProviderModelLibrary(provider);
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!catalog) return <p role="status">{t('common:status.loading')}</p>;
  return <ModelLibraryPanel initialProvider={provider} hideProviderSelector actions={actions} providerModelCatalog={providerModelCatalog} />;
}
