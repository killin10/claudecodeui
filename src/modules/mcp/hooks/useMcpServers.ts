import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { MCP_PROVIDER_NAMES, MCP_PROVIDERS } from '@/shared/constants';
import { useProviderCapabilitiesState } from '@/shared/hooks/useProviderCapabilities';
import type {
  AggregatedMcpServer,
  McpCapabilitiesByProvider,
  McpProject,
  McpProvider,
  McpScope,
  SaveMcpServerPayload,
} from '@/shared/types';
import { formatProviderRejection, getErrorMessage, getProjectPath, getProviderRejection } from '@/modules/mcp/utils/mcpFormatting';

/** Which half of the MCP page is shown: servers in every provider's user config, or one project's project and local configs. */
type McpViewScope = 'user' | 'project';

type McpViewTarget = {
  viewScope: McpViewScope;
  workspacePath: string;
};

type AggregatedResponse = {
  data: { scopes: Record<McpScope, AggregatedMcpServer[]> };
};

type FanOutResponse = {
  data: { results: Array<{ provider: McpProvider; action: string; error?: string }> };
};

type DeleteFanOutResponse = {
  data?: { results?: Array<{ provider: McpProvider; removed?: boolean; error?: string }> };
};

type ProjectOption = {
  path: string;
  label: string;
};

const SCOPE_ORDER: Record<McpScope, number> = { user: 0, project: 1, local: 2 };

const sortServers = (servers: AggregatedMcpServer[]): AggregatedMcpServer[] => (
  [...servers].sort((left, right) => (
    SCOPE_ORDER[left.scope] - SCOPE_ORDER[right.scope] || left.name.localeCompare(right.name)
  ))
);

const isSameView = (left: McpViewTarget, right: McpViewTarget): boolean => (
  left.viewScope === right.viewScope && left.workspacePath === right.workspacePath
);

/** Stable identity of one row, used for React keys and in-flight chip toggles. */
export const getServerKey = (server: Pick<AggregatedMcpServer, 'scope' | 'workspacePath' | 'name'>): string => (
  `${server.scope}:${server.workspacePath || 'user'}:${server.name}`
);

type UseMcpServersArgs = {
  currentProjects: McpProject[];
};

export function useMcpServers({ currentProjects }: UseMcpServersArgs) {
  const { t } = useTranslation('settings');
  const { capabilities: providerMatrix, error: capabilitiesError } = useProviderCapabilitiesState();
  const capabilities = useMemo<McpCapabilitiesByProvider | null>(() => {
    if (!providerMatrix) return null;
    const byProvider: McpCapabilitiesByProvider = {};
    for (const provider of MCP_PROVIDERS) {
      const mcp = providerMatrix[provider]?.mcp;
      if (mcp) {
        byProvider[provider] = mcp;
      }
    }
    return byProvider;
  }, [providerMatrix]);
  // User configs are the common case, so the page opens on them; project configs load only when asked for.
  const [viewScope, setViewScope] = useState<McpViewScope>('user');
  // The project the user picked for the project view; empty means "the first project".
  const [pickedProjectPath, setPickedProjectPath] = useState('');
  // The rows of the current view, one per server name, merged across providers by the backend.
  const [servers, setServers] = useState<AggregatedMcpServer[]>([]);
  // True while the list request for the current view is in flight and nothing is shown yet.
  const [isLoading, setIsLoading] = useState(false);
  // The list request's failure; clears on the next successful load.
  const [loadError, setLoadError] = useState<string | null>(null);
  // The last failed chip toggle or delete, shown above the list until the next action.
  const [actionError, setActionError] = useState<string | null>(null);
  // Brief "saved" confirmation after a successful write; auto-clears.
  const [saveStatus, setSaveStatus] = useState<'success' | null>(null);
  // Which row's chips are being written, so the row cannot be toggled twice before the refresh.
  const [pendingServerKey, setPendingServerKey] = useState<string | null>(null);
  // The open form and its edit target: null is closed, `{ editingServer: null }` is "add".
  const [serverForm, setServerForm] = useState<{ editingServer: AggregatedMcpServer | null } | null>(null);
  const activeLoadIdRef = useRef(0);

  const projectOptions = useMemo<ProjectOption[]>(() => {
    const seen = new Set<string>();
    return currentProjects.reduce<ProjectOption[]>((acc, project) => {
      const projectPath = getProjectPath(project);
      if (!projectPath || seen.has(projectPath)) {
        return acc;
      }
      seen.add(projectPath);
      acc.push({ path: projectPath, label: project.displayName || project.projectId });
      return acc;
    }, []);
  }, [currentProjects]);

  // The project view lands on the first project until the user picks another.
  const selectedProjectPath = projectOptions.some((project) => project.path === pickedProjectPath)
    ? pickedProjectPath
    : projectOptions[0]?.path ?? '';
  // The workspace the current view reads from: none for user configs.
  const workspacePath = viewScope === 'project' ? selectedProjectPath : '';
  const currentViewRef = useRef<McpViewTarget>({ viewScope, workspacePath });

  // Changing what the page looks at closes the form and clears the stale action error with it.
  const changeViewScope = useCallback((nextScope: McpViewScope) => {
    const nextTarget: McpViewTarget = {
      viewScope: nextScope,
      workspacePath: nextScope === 'project' ? selectedProjectPath : '',
    };
    if (isSameView(currentViewRef.current, nextTarget)) {
      return;
    }
    currentViewRef.current = nextTarget;
    activeLoadIdRef.current += 1;
    setViewScope(nextScope);
    setServerForm(null);
    setActionError(null);
  }, [selectedProjectPath]);

  const changeSelectedProjectPath = useCallback((nextPath: string) => {
    const nextTarget: McpViewTarget = {
      viewScope: currentViewRef.current.viewScope,
      workspacePath: currentViewRef.current.viewScope === 'project' ? nextPath : '',
    };
    if (isSameView(currentViewRef.current, nextTarget)) {
      return;
    }
    currentViewRef.current = nextTarget;
    activeLoadIdRef.current += 1;
    setPickedProjectPath(nextPath);
    setServerForm(null);
    setActionError(null);
  }, []);

  const loadServers = useCallback(async (target: McpViewTarget) => {
    const loadId = activeLoadIdRef.current + 1;
    activeLoadIdRef.current = loadId;

    if (target.viewScope === 'project' && !target.workspacePath) {
      setServers([]);
      setIsLoading(false);
      setLoadError(null);
      return;
    }

    setIsLoading(true);
    setLoadError(null);
    try {
      const response = await api.providers.aggregatedMcpServers(
        target.workspacePath ? { workspacePath: target.workspacePath } : {},
      );
      const body = await readApiJson<AggregatedResponse>(response);
      if (activeLoadIdRef.current !== loadId || !isSameView(currentViewRef.current, target)) {
        return;
      }
      const rows = target.viewScope === 'user'
        ? body.data.scopes.user
        : [...body.data.scopes.project, ...body.data.scopes.local];
      setServers(sortServers(rows));
    } catch (error) {
      if (activeLoadIdRef.current === loadId && isSameView(currentViewRef.current, target)) {
        setLoadError(getErrorMessage(error));
      }
    } finally {
      if (activeLoadIdRef.current === loadId && isSameView(currentViewRef.current, target)) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const target: McpViewTarget = { viewScope, workspacePath };
    currentViewRef.current = target;
    let cancelled = false;
    const loadId = activeLoadIdRef.current + 1;
    activeLoadIdRef.current = loadId;

    const run = async () => {
      if (target.viewScope === 'project' && !target.workspacePath) {
        if (!cancelled && activeLoadIdRef.current === loadId) {
          setServers([]);
          setIsLoading(false);
          setLoadError(null);
        }
        return;
      }

      if (!cancelled && activeLoadIdRef.current === loadId) {
        setIsLoading(true);
        setLoadError(null);
      }
      try {
        const response = await api.providers.aggregatedMcpServers(
          target.workspacePath ? { workspacePath: target.workspacePath } : {},
        );
        const body = await readApiJson<AggregatedResponse>(response);
        if (cancelled || activeLoadIdRef.current !== loadId || !isSameView(currentViewRef.current, target)) {
          return;
        }
        const rows = target.viewScope === 'user'
          ? body.data.scopes.user
          : [...body.data.scopes.project, ...body.data.scopes.local];
        setServers(sortServers(rows));
      } catch (error) {
        if (!cancelled && activeLoadIdRef.current === loadId && isSameView(currentViewRef.current, target)) {
          setLoadError(getErrorMessage(error));
        }
      } finally {
        if (!cancelled && activeLoadIdRef.current === loadId && isSameView(currentViewRef.current, target)) {
          setIsLoading(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [viewScope, workspacePath]);

  useEffect(() => {
    if (saveStatus === null) {
      return;
    }
    const timer = window.setTimeout(() => setSaveStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  const openForm = useCallback((server?: AggregatedMcpServer) => {
    setServerForm({ editingServer: server ?? null });
  }, []);

  const closeForm = useCallback(() => {
    setServerForm(null);
  }, []);

  const describeFailures = useCallback((failures: Array<{ provider: McpProvider; error?: string }>): string => (
    failures
      .map((failure) => `${MCP_PROVIDER_NAMES[failure.provider]}: ${failure.error || t('mcpServersErrors.unknownError')}`)
      .join('; ')
  ), [t]);

  const submitForm = useCallback(async (payload: SaveMcpServerPayload, piSwitchOnly = false) => {
    const startedView: McpViewTarget = { viewScope, workspacePath };
    let failures: FanOutResponse['data']['results'] = [];
    if (piSwitchOnly && payload.piEnabled !== undefined) {
      const response = await api.providers.setMcpServerEnabled('pi', payload.name, {
        scope: payload.scope, workspacePath: payload.workspacePath, enabled: payload.piEnabled,
      });
      await readApiJson<unknown>(response);
    } else {
      const response = await api.providers.saveMcpServerToProviders(payload.name, payload);
      const body = await readApiJson<FanOutResponse>(response);
      failures = body.data.results.filter((result) => result.error);
    }
    if (isSameView(currentViewRef.current, startedView)) {
      await loadServers(currentViewRef.current);
    }

    if (failures.length > 0) {
      throw new Error(t('mcpServersErrors.saveFailedForProviders', { details: describeFailures(failures) }));
    }

    if (isSameView(currentViewRef.current, startedView)) {
      setSaveStatus('success');
      closeForm();
    }
  }, [closeForm, describeFailures, loadServers, t, viewScope, workspacePath]);

  const deleteServer = useCallback(async (server: AggregatedMcpServer) => {
    if (!window.confirm(t('mcpServersErrors.deleteConfirm', { name: server.name }))) {
      return;
    }

    const startedView: McpViewTarget = { viewScope, workspacePath };
    const serverKey = getServerKey(server);
    setActionError(null);
    setPendingServerKey(serverKey);
    try {
      const response = await api.providers.deleteMcpServerFromAllProviders(server.name, {
        scope: server.scope,
        workspacePath: server.workspacePath,
      });
      const body = await readApiJson<DeleteFanOutResponse>(response);
      const failures = (body?.data?.results ?? []).filter((result) => result.error);
      if (isSameView(currentViewRef.current, startedView)) {
        await loadServers(currentViewRef.current);
      }
      if (isSameView(currentViewRef.current, startedView)) {
        if (failures.length > 0) {
          setActionError(describeFailures(failures));
        } else {
          setSaveStatus('success');
        }
      }
    } catch (error) {
      if (isSameView(currentViewRef.current, startedView)) {
        setActionError(getErrorMessage(error));
      }
    } finally {
      setPendingServerKey((current) => (current === serverKey ? null : current));
    }
  }, [describeFailures, loadServers, t, viewScope, workspacePath]);

  /**
   * Toggle a stored native switch in place. For other copies, keep the add/remove
   * behavior; only adding a new copy should use the row's shown definition.
   */
  const toggleProvider = useCallback(async (server: AggregatedMcpServer, provider: McpProvider) => {
    const { presence, enabled } = server.providers[provider] ?? {};
    if (!capabilities || presence === 'unsupported' || server.managed) {
      return;
    }

    const startedView: McpViewTarget = { viewScope, workspacePath };
    const serverKey = getServerKey(server);
    setActionError(null);
    setPendingServerKey(serverKey);
    try {
      if (enabled !== undefined) {
        const response = await api.providers.setMcpServerEnabled(provider, server.name, {
          scope: server.scope, workspacePath: server.workspacePath, enabled: !enabled,
        });
        await readApiJson<unknown>(response);
      } else if (presence === 'present') {
        const response = await api.providers.deleteMcpServer(provider, server.name, {
          scope: server.scope,
          workspacePath: server.workspacePath,
        });
        await readApiJson<unknown>(response);
      } else {
        const rejection = getProviderRejection(provider, server.scope, server.definition.transport, capabilities);
        if (rejection) {
          throw new Error(formatProviderRejection(t, rejection, server.scope, server.definition.transport));
        }
        const response = await api.providers.saveMcpServer(provider, {
          ...server.definition,
          name: server.name,
          scope: server.scope,
          workspacePath: server.workspacePath,
        });
        await readApiJson<unknown>(response);
      }
      if (isSameView(currentViewRef.current, startedView)) {
        await loadServers(currentViewRef.current);
        setSaveStatus('success');
      }
    } catch (error) {
      if (isSameView(currentViewRef.current, startedView)) {
        setActionError(getErrorMessage(error));
      }
    } finally {
      setPendingServerKey((current) => (current === serverKey ? null : current));
    }
  }, [capabilities, loadServers, t, viewScope, workspacePath]);

  return {
    capabilities,
    capabilitiesError,
    viewScope,
    setViewScope: changeViewScope,
    projectOptions,
    selectedProjectPath,
    setSelectedProjectPath: changeSelectedProjectPath,
    workspacePath,
    servers,
    isLoading,
    loadError,
    actionError,
    saveStatus,
    pendingServerKey,
    serverForm,
    openForm,
    closeForm,
    submitForm,
    deleteServer,
    toggleProvider,
  };
}
