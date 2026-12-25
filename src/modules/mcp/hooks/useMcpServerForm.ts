import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { MCP_PROVIDER_NAMES, MCP_PROVIDERS } from '@/shared/constants';
import type {
  AggregatedMcpServer,
  McpCapabilitiesByProvider,
  McpFormState,
  McpProvider,
  McpProviderRejection,
  McpScope,
  McpTransport,
  SaveMcpServerPayload,
} from '@/shared/types';
import {
  createMcpPayloadFromForm,
  formatKeyValueLines,
  formatProviderRejection,
  getErrorMessage,
  getProviderRejection,
  getSupportedFields,
  isMcpTransport,
  parseKeyValueLines,
  parseListLines,
} from '@/modules/mcp/utils/mcpFormatting';

type UseMcpServerFormArgs = {
  editingServer: AggregatedMcpServer | null;
  /** Scopes this form may write to: `['user']` from the user view, `['project', 'local']` from a project. */
  scopeOptions: McpScope[];
  /** The project the form writes into when the scope is not `user`; empty in the user view. */
  workspacePath: string;
  capabilities: McpCapabilitiesByProvider;
  onSubmit: (payload: SaveMcpServerPayload, piSwitchOnly?: boolean) => Promise<void>;
};

type MultilineFieldText = {
  args: string;
  env: string;
  headers: string;
  envVars: string;
};

const DEFAULT_MCP_FORM: McpFormState = {
  name: '',
  scope: 'user',
  workspacePath: '',
  providers: [],
  transport: 'stdio',
  command: '',
  args: [],
  env: {},
  cwd: '',
  url: '',
  headers: {},
  envVars: [],
  bearerTokenEnvVar: '',
  envHttpHeaders: {},
  importMode: 'form',
  jsonInput: '',
};

const getAvailableTransports = (
  scope: McpScope,
  capabilities: McpCapabilitiesByProvider,
): McpTransport[] => {
  const transports = new Set<McpTransport>();
  MCP_PROVIDERS.forEach((provider) => {
    const providerCapabilities = capabilities[provider];
    if (providerCapabilities?.scopes.includes(scope)) {
      providerCapabilities.transports.forEach((transport) => transports.add(transport));
    }
  });
  return (['stdio', 'http', 'sse'] as McpTransport[]).filter((transport) => transports.has(transport));
};

const extractJsonTransport = (value: string): McpTransport | null => {
  if (!value.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as { type?: unknown; transport?: unknown };
    const raw = typeof record.transport === 'string' && record.transport.trim()
      ? record.transport.trim()
      : typeof record.type === 'string' && record.type.trim()
        ? record.type.trim()
        : undefined;
    return isMcpTransport(raw) ? raw : null;
  } catch {
    return null;
  }
};

const providersAccepting = (
  scope: McpScope,
  transport: McpTransport,
  capabilities: McpCapabilitiesByProvider,
): McpProvider[] => (
  MCP_PROVIDERS.filter((provider) => getProviderRejection(provider, scope, transport, capabilities) === null)
);

const createBlankForm = (
  scope: McpScope,
  workspacePath: string,
  capabilities: McpCapabilitiesByProvider,
): McpFormState => {
  const transport = getAvailableTransports(scope, capabilities)[0] ?? DEFAULT_MCP_FORM.transport;
  return {
    ...DEFAULT_MCP_FORM,
    scope,
    workspacePath: scope === 'user' ? '' : workspacePath,
    transport,
    // A new server goes to every provider that can take it; the user unticks the rest.
    providers: providersAccepting(scope, transport, capabilities),
    args: [],
    env: {},
    headers: {},
    envVars: [],
    envHttpHeaders: {},
  };
};

const createFormStateFromServer = (server: AggregatedMcpServer): McpFormState => ({
  ...DEFAULT_MCP_FORM,
  name: server.name,
  scope: server.scope,
  workspacePath: server.workspacePath || '',
  providers: MCP_PROVIDERS.filter((provider) => (
    server.providers[provider]?.presence === 'present' && server.providers[provider].enabled !== false
  )),
  transport: server.definition.transport,
  command: server.definition.command || '',
  args: server.definition.args || [],
  env: server.definition.env || {},
  cwd: server.definition.cwd || '',
  url: server.definition.url || '',
  headers: server.definition.headers || {},
  envVars: server.definition.envVars || [],
  bearerTokenEnvVar: server.definition.bearerTokenEnvVar || '',
  envHttpHeaders: server.definition.envHttpHeaders || {},
});

const createMultilineTextFromForm = (formData: McpFormState): MultilineFieldText => ({
  args: formData.args.join('\n'),
  env: formatKeyValueLines(formData.env),
  headers: formatKeyValueLines(formData.headers),
  envVars: formData.envVars.join('\n'),
});

// Compare the raw fields, before submission trims values or filters provider-specific fields.
const exceptPiSwitch = (form: McpFormState, text: MultilineFieldText) => JSON.stringify({
  ...form, providers: form.providers.filter(id => id !== 'pi'), text,
});

export function useMcpServerForm({
  editingServer,
  scopeOptions,
  workspacePath,
  capabilities,
  onSubmit,
}: UseMcpServerFormArgs) {
  const { t } = useTranslation('settings');
  const initialForm = () => (
    editingServer
      ? createFormStateFromServer(editingServer)
      : createBlankForm(scopeOptions[0] ?? 'user', workspacePath, capabilities)
  );
  // The structured form values; textareas keep their own raw text below until submit.
  const [formData, setFormData] = useState<McpFormState>(initialForm);
  // Raw textarea text, so blank lines and half-typed KEY=value entries survive while editing.
  const [multilineText, setMultilineText] = useState<MultilineFieldText>(() => createMultilineTextFromForm(initialForm()));
  // Disables the submit button while the save request is in flight.
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The save request's error, shown inside the modal so the user can fix the form and retry.
  const [submitError, setSubmitError] = useState<string | null>(null);

  // The modal is mounted only while open and remounted per edit target, so the
  // initializers above are the only place the form is seeded.
  const isEditing = Boolean(editingServer);

  // Every transport some provider can speak within this scope; picking one a
  // provider lacks unticks that provider rather than hiding the transport.
  const availableTransports = useMemo<McpTransport[]>(
    () => getAvailableTransports(formData.scope, capabilities),
    [capabilities, formData.scope],
  );

  // In JSON mode, provider availability and rejections follow the transport declared in the pasted payload.
  const effectiveTransport = useMemo<McpTransport>(
    () => (formData.importMode === 'json' ? (extractJsonTransport(formData.jsonInput) ?? formData.transport) : formData.transport),
    [formData.importMode, formData.jsonInput, formData.transport],
  );

  const jsonValidationError = useMemo(() => {
    if (formData.importMode !== 'json' || !formData.jsonInput.trim()) {
      return '';
    }

    try {
      const parsed = JSON.parse(formData.jsonInput) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return t('mcpForm.validation.invalidJson');
      }
      const record = parsed as { type?: unknown; transport?: unknown; command?: unknown; url?: unknown };
      const transportInput = (typeof record.transport === 'string' && record.transport.trim())
        || (typeof record.type === 'string' && record.type.trim());
      if (!isMcpTransport(transportInput)) {
        return t('mcpForm.validation.missingType');
      }
      if (!availableTransports.includes(transportInput)) {
        return t('mcpForm.validation.unsupportedTransport', { transport: transportInput });
      }
      if (transportInput === 'stdio' && !(typeof record.command === 'string' && record.command.trim())) {
        return t('mcpForm.validation.stdioRequiresCommand');
      }
      if ((transportInput === 'http' || transportInput === 'sse') && !(typeof record.url === 'string' && record.url.trim())) {
        return t('mcpForm.validation.httpRequiresUrl', { type: transportInput });
      }
      return '';
    } catch {
      return t('mcpForm.validation.invalidJson');
    }
  }, [availableTransports, formData.importMode, formData.jsonInput, t]);

  const providerOptions = useMemo(() => (
    MCP_PROVIDERS.map((provider) => ({
      provider,
      name: MCP_PROVIDER_NAMES[provider],
      selected: formData.providers.includes(provider),
      rejection: getProviderRejection(provider, formData.scope, effectiveTransport, capabilities),
    }))
  ), [capabilities, effectiveTransport, formData.providers, formData.scope]);

  // An unchecked existing Pi copy still stores the definition, including Pi-only fields.
  const piEnabled = editingServer?.providers.pi?.enabled !== undefined
    && !getProviderRejection('pi', formData.scope, effectiveTransport, capabilities)
    ? formData.providers.includes('pi')
    : undefined;
  const storedProviders = useMemo<McpProvider[]>(
    () => piEnabled === false ? [...formData.providers, 'pi'] : formData.providers,
    [formData.providers, piEnabled],
  );
  const supportedFields = useMemo(
    () => getSupportedFields(storedProviders, capabilities),
    [capabilities, storedProviders],
  );

  const describeRejection = (rejection: McpProviderRejection): string =>
    formatProviderRejection(t, rejection, formData.scope, effectiveTransport);

  const updateForm = <K extends keyof McpFormState>(key: K, value: McpFormState[K]) => {
    setFormData((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'importMode') {
        const nextTransport = value === 'json'
          ? (extractJsonTransport(prev.jsonInput) ?? prev.transport)
          : prev.transport;
        next.providers = prev.providers.filter(
          (provider) => getProviderRejection(provider, prev.scope, nextTransport, capabilities) === null,
        );
      }
      return next;
    });
  };

  const updateScope = (scope: McpScope) => {
    if (!scopeOptions.includes(scope)) {
      return;
    }
    const nextTransports = getAvailableTransports(scope, capabilities);
    setFormData((prev) => {
      const nextTransport = nextTransports.includes(prev.transport)
        ? prev.transport
        : (nextTransports[0] ?? prev.transport);
      const nextEffectiveTransport = prev.importMode === 'json'
        ? (extractJsonTransport(prev.jsonInput) ?? nextTransport)
        : nextTransport;
      return {
        ...prev,
        scope,
        workspacePath: scope === 'user' ? '' : workspacePath,
        transport: nextTransport,
        providers: prev.providers.filter(
          (provider) => getProviderRejection(provider, scope, nextEffectiveTransport, capabilities) === null,
        ),
      };
    });
  };

  const updateTransport = (transport: McpTransport) => {
    if (!availableTransports.includes(transport)) {
      return;
    }
    setFormData((prev) => ({
      ...prev,
      transport,
      providers: prev.providers.filter((provider) => getProviderRejection(provider, prev.scope, transport, capabilities) === null),
    }));
  };

  const toggleProvider = (provider: McpProvider) => {
    setFormData((prev) => {
      if (prev.providers.includes(provider)) {
        return { ...prev, providers: prev.providers.filter((entry) => entry !== provider) };
      }
      const prevEffectiveTransport = prev.importMode === 'json'
        ? (extractJsonTransport(prev.jsonInput) ?? prev.transport)
        : prev.transport;
      if (getProviderRejection(provider, prev.scope, prevEffectiveTransport, capabilities)) {
        return prev;
      }
      return { ...prev, providers: MCP_PROVIDERS.filter((entry) => entry === provider || prev.providers.includes(entry)) };
    });
  };

  const updateJsonInput = (value: string) => {
    const jsonTransport = extractJsonTransport(value);
    setFormData((prev) => ({
      ...prev,
      jsonInput: value,
      providers: jsonTransport
        ? prev.providers.filter((provider) => getProviderRejection(provider, prev.scope, jsonTransport, capabilities) === null)
        : prev.providers,
    }));
  };

  const updateMultilineText = <K extends keyof MultilineFieldText>(key: K, value: MultilineFieldText[K]) => {
    setMultilineText((prev) => ({ ...prev, [key]: value }));
  };

  const createSubmitFormData = (): McpFormState => ({
    ...formData,
    providers: storedProviders,
    args: parseListLines(multilineText.args),
    env: parseKeyValueLines(multilineText.env),
    headers: parseKeyValueLines(multilineText.headers),
    envVars: parseListLines(multilineText.envVars),
  });

  const canSubmit = useMemo(() => {
    if (!formData.name.trim() || storedProviders.length === 0) {
      return false;
    }

    if (formData.scope !== 'user' && !formData.workspacePath.trim()) {
      return false;
    }

    if (formData.providers.some((provider) => getProviderRejection(provider, formData.scope, effectiveTransport, capabilities) !== null)) {
      return false;
    }

    if (formData.importMode === 'json') {
      return Boolean(formData.jsonInput.trim()) && !jsonValidationError;
    }

    if (formData.transport === 'stdio') {
      return Boolean(formData.command.trim());
    }

    return Boolean(formData.url.trim());
  }, [capabilities, effectiveTransport, formData, jsonValidationError, storedProviders]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const payload = createMcpPayloadFromForm(createSubmitFormData(), capabilities, {
        rejectionMessage: describeRejection,
      });
      // A switch alone must not synchronize drifted definitions or rewrite credentials.
      const initial = initialForm();
      const piSwitchOnly = piEnabled !== undefined && piEnabled !== editingServer?.providers.pi.enabled
        && exceptPiSwitch(formData, multilineText) === exceptPiSwitch(initial, createMultilineTextFromForm(initial));
      await onSubmit({
        ...payload,
        piEnabled,
        previousName: editingServer && editingServer.name !== payload.name ? editingServer.name : undefined,
      }, piSwitchOnly);
    } catch (error) {
      setSubmitError(getErrorMessage(error));
    } finally {
      setIsSubmitting(false);
    }
  };

  return {
    formData,
    multilineText,
    availableTransports,
    providerOptions,
    supportedFields,
    describeRejection,
    isEditing,
    isSubmitting,
    submitError,
    jsonValidationError,
    canSubmit,
    updateForm,
    updateScope,
    updateTransport,
    toggleProvider,
    updateJsonInput,
    updateMultilineText,
    handleSubmit,
  };
}
