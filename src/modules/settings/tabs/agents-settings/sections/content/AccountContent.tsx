import { AlertTriangle, LogIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ProviderCliVersion from '@/modules/settings/tabs/agents-settings/sections/content/ProviderCliVersion';
import { OpenCodeAvailability } from '@/modules/settings/tabs/agents-settings/sections/content/OpenCodeAvailability';
import { PROVIDER_DISPLAY_NAMES } from '@/shared/constants';
import { Badge, Button, LLMProviderLogo } from '@/shared/ui';
import type { AgentProvider, AgentSettingsProject, ProviderAuthStatus, ProviderAuthSubscriptionOverride } from '@/shared/types';

type AccountContentProps = {
  agent: AgentProvider;
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
  projects?: AgentSettingsProject[];
};

type AgentVisualConfig = {
  name: string;
  bgClass: string;
  borderClass: string;
  textClass: string;
  subtextClass: string;
  buttonClass: string;
  description?: string;
};

const agentConfig: Record<AgentProvider, AgentVisualConfig> = {
  antigravity: {
    name: PROVIDER_DISPLAY_NAMES.antigravity,
    bgClass: 'bg-muted/50',
    borderClass: 'border-border',
    textClass: 'text-foreground',
    subtextClass: 'text-muted-foreground',
    buttonClass: 'bg-blue-600 hover:bg-blue-700',
  },
  claude: {
    name: PROVIDER_DISPLAY_NAMES.claude,
    bgClass: 'bg-blue-50 dark:bg-blue-900/20',
    borderClass: 'border-blue-200 dark:border-blue-800',
    textClass: 'text-blue-900 dark:text-blue-100',
    subtextClass: 'text-blue-700 dark:text-blue-300',
    buttonClass: 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800',
  },
  cursor: {
    name: PROVIDER_DISPLAY_NAMES.cursor,
    bgClass: 'bg-purple-50 dark:bg-purple-900/20',
    borderClass: 'border-purple-200 dark:border-purple-800',
    textClass: 'text-purple-900 dark:text-purple-100',
    subtextClass: 'text-purple-700 dark:text-purple-300',
    buttonClass: 'bg-purple-600 hover:bg-purple-700 active:bg-purple-800',
  },
  codex: {
    name: PROVIDER_DISPLAY_NAMES.codex,
    bgClass: 'bg-muted/50',
    borderClass: 'border-gray-300 dark:border-gray-600',
    textClass: 'text-gray-900 dark:text-gray-100',
    subtextClass: 'text-gray-700 dark:text-gray-300',
    buttonClass: 'bg-gray-800 hover:bg-gray-900 active:bg-gray-950 dark:bg-gray-700 dark:hover:bg-gray-600 dark:active:bg-gray-500',
  },
  opencode: {
    name: PROVIDER_DISPLAY_NAMES.opencode,
    description: 'OpenCode CLI assistant',
    bgClass: 'bg-zinc-50 dark:bg-zinc-900/20',
    borderClass: 'border-zinc-200 dark:border-zinc-700',
    textClass: 'text-zinc-900 dark:text-zinc-100',
    subtextClass: 'text-zinc-700 dark:text-zinc-300',
    buttonClass: 'bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-950 dark:bg-zinc-700 dark:hover:bg-zinc-600',
  },
  pi: {
    name: PROVIDER_DISPLAY_NAMES.pi,
    description: 'Pi Coding Agent CLI',
    bgClass: 'bg-muted/50',
    borderClass: 'border-border',
    textClass: 'text-foreground',
    subtextClass: 'text-muted-foreground',
    buttonClass: 'bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-950 dark:bg-zinc-700 dark:hover:bg-zinc-600',
  },
};

type SubscriptionOverrideNoticeProps = {
  override: ProviderAuthSubscriptionOverride;
};

// Issue #568: Claude Code prefers ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN over
// the `claude /login` subscription and says nothing about it, so a subscriber
// who also has a key in the server env is billed pay-as-you-go without knowing.
// The server only reports the override while a usable login is really being
// bypassed, so this stays out of the way for key-only and login-only setups.
function SubscriptionOverrideNotice({ override }: SubscriptionOverrideNoticeProps) {
  const { t } = useTranslation('settings');
  const source = t(`agents.subscriptionOverride.source.${override.source}`);
  const description = override.subscriptionEmail
    ? t('agents.subscriptionOverride.descriptionWithEmail', {
      variable: override.variable,
      source,
      email: override.subscriptionEmail,
    })
    : t('agents.subscriptionOverride.description', { variable: override.variable, source });

  return (
    <div
      role="alert"
      data-testid="provider-auth-subscription-override"
      className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-900/30"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="space-y-1 text-sm text-amber-900 dark:text-amber-100">
          <div className="font-medium">{t('agents.subscriptionOverride.title')}</div>
          <p>{description}</p>
          <p>{t(`agents.subscriptionOverride.fix.${override.source}`, { variable: override.variable })}</p>
        </div>
      </div>
    </div>
  );
}

/** Formats raw provider auth method slugs into human-readable localized labels. */
function formatAuthMethod(
  method: string | null | undefined,
  t: (key: string, options?: { defaultValue?: string }) => string,
): string | null {
  if (!method) {
    return null;
  }
  if (method === 'api_key') {
    return t('agents.authStatus.methods.api_key', { defaultValue: 'API Key' });
  }
  if (method === 'oauth') {
    return t('agents.authStatus.methods.oauth', { defaultValue: 'OAuth' });
  }
  return method;
}

/** Rendered by AgentCategoryContentSection for the "account" category to show sign-in state for one provider. */
export default function AccountContent({ agent, authStatus, onLogin, projects = [] }: AccountContentProps) {
  const { t } = useTranslation('settings');
  const config = agentConfig[agent];
  const isMissingCli = authStatus?.installed === false;
  // On Amazon Bedrock the CLI authenticates with AWS. The server's label names
  // the provider and its credential source. A CLI login changes nothing there.
  const usesBedrock = authStatus.method === 'bedrock';

  return (
    <div className="space-y-6">
      <div className="mb-4 flex items-center gap-3">
        <LLMProviderLogo provider={agent} className="h-6 w-6" />
        <div>
          <h3 className="text-lg font-medium text-foreground">{config.name}</h3>
          <p className="text-sm text-muted-foreground">
            {t(`agents.account.${agent}.description`, {
              defaultValue: config.description || `${config.name} CLI assistant`,
            })}
          </p>
        </div>
      </div>

      <div className={`${config.bgClass} border ${config.borderClass} rounded-lg p-4`}>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <div className={`font-medium ${config.textClass}`}>
                {agent === 'opencode' ? t('opencodeAvailability.credentials', 'Detected credentials') : t('agents.connectionStatus')}
              </div>
              <div className={`text-sm ${config.subtextClass}`}>
                {authStatus.loading ? (
                  t('agents.authStatus.checkingAuth')
                ) : isMissingCli ? (
                  t('agents.cli.notInstalled', {
                    agent: config.name,
                    defaultValue: `${config.name} CLI is not installed on the server.`,
                  })
                ) : authStatus.authenticated && usesBedrock ? (
                  authStatus.email
                ) : authStatus.authenticated ? (
                  agent === 'opencode' ? (
                    authStatus.email || authStatus.method
                  ) : agent === 'pi' ? (
                    authStatus.email || formatAuthMethod(authStatus.method, t)
                  ) : (
                    t('agents.authStatus.loggedInAs', {
                      email: authStatus.email || t('agents.authStatus.authenticatedUser'),
                    })
                  )
                ) : (
                  authStatus.authenticated === null ? t('agents.authStatus.unknown', 'Unknown') : agent === 'opencode' ? t('opencodeAvailability.noCredentials', 'No credentials detected here; check project availability below.') : t('agents.authStatus.notConnected')
                )}
              </div>
            </div>
            <div>
              {authStatus.loading ? (
                <Badge variant="secondary" className="bg-muted">
                  {t('agents.authStatus.checking')}
                </Badge>
              ) : isMissingCli ? (
                <Badge variant="secondary" className="bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                  {t('agents.authStatus.notInstalled', { defaultValue: 'Not installed' })}
                </Badge>
              ) : authStatus.authenticated ? (
                <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                  {agent === 'opencode' ? t('opencodeAvailability.detected', 'Detected') : t('agents.authStatus.connected')}
                </Badge>
              ) : (
                <Badge variant="secondary" className="bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300">
                  {authStatus.authenticated === null ? t('agents.authStatus.unknown', 'Unknown') : agent === 'opencode' ? t('opencodeAvailability.notDetected', 'Not detected') : t('agents.authStatus.disconnected')}
                </Badge>
              )}
            </div>
          </div>

          {!authStatus.loading && authStatus.subscriptionOverride && (
            <SubscriptionOverrideNotice override={authStatus.subscriptionOverride} />
          )}
          {agent === 'opencode' && <OpenCodeAvailability projects={projects} />}
          <ProviderCliVersion
            key={agent}
            agent={agent}
            installedVersion={authStatus.installedVersion ?? null}
            textClass={config.textClass}
            subtextClass={config.subtextClass}
          />

          {/* Pi supports multiple providers simultaneously (mixing API keys and OAuth logins), so keep CLI login accessible even when an API key is already configured. */}
          {!isMissingCli && !usesBedrock && (authStatus.method !== 'api_key' || agent === 'pi') && (
            <div className="border-t border-border/50 pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className={`font-medium ${config.textClass}`}>
                    {authStatus.authenticated ? t('agents.login.reAuthenticate') : t('agents.login.title')}
                  </div>
                  <div className={`text-sm ${config.subtextClass}`}>
                    {authStatus.authenticated
                      ? t('agents.login.reAuthDescription')
                      : t('agents.login.description', { agent: config.name })}
                  </div>
                </div>
                <Button
                  type="button"
                  onClick={onLogin}
                  className={`${config.buttonClass} text-white`}
                  size="sm"
                >
                  <LogIn className="mr-2 h-4 w-4" />
                  {authStatus.authenticated ? t('agents.login.reLoginButton') : t('agents.login.button')}
                </Button>
              </div>
            </div>
          )}

          {!isMissingCli && authStatus.error && (
            <div className="border-t border-border/50 pt-4">
              <div className="text-sm text-red-600 dark:text-red-400">
                {t('agents.error', { error: authStatus.error })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
