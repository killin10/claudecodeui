import { useEffect, useState } from 'react';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

type PiPermissionsResponse = {
  data?: { rules?: string[] };
  rules?: string[];
};

function readRules(payload: PiPermissionsResponse): string[] {
  const list = payload.data?.rules ?? payload.rules;
  return Array.isArray(list) ? list : [];
}

/**
 * Rendered by AgentCategoryContentSection under Pi → Permissions so users can
 * inspect, add, and revoke fine-grained "Always allow" rules saved in `~/.cloudcli/pi-approvals.json`.
 */
export default function PiPermissionsContent() {
  const { t } = useTranslation('settings');
  const [rules, setRules] = useState<string[]>([]);
  const [newRule, setNewRule] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyRule, setBusyRule] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api.providers.piSettingsPermissions()
      .then((response) => readApiJson<PiPermissionsResponse>(response))
      .then((data) => {
        if (!active) return;
        setRules(readRules(data));
        setError(null);
      })
      .catch(() => {
        if (!active) return;
        setError(t('piPermissions.loadFailed'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [t]);

  async function handleAddRule() {
    const trimmed = newRule.trim();
    if (!trimmed || busyRule !== null) return;
    setBusyRule('__add__');
    setError(null);
    try {
      const data = await readApiJson<PiPermissionsResponse>(
        await api.providers.addPiSettingsPermission(trimmed),
      );
      setRules(readRules(data));
      setNewRule('');
    } catch {
      setError(t('piPermissions.saveFailed'));
    } finally {
      setBusyRule(null);
    }
  }

  async function handleRemoveRule(rule: string) {
    if (busyRule !== null) return;
    setBusyRule(rule);
    setError(null);
    try {
      const data = await readApiJson<PiPermissionsResponse>(
        await api.providers.removePiSettingsPermission(rule),
      );
      setRules(readRules(data));
    } catch {
      setError(t('piPermissions.saveFailed'));
    } finally {
      setBusyRule(null);
    }
  }

  return (
    <div className="space-y-4 border-t border-border pt-6">
      <div>
        <h3 className="text-base font-medium text-foreground">{t('piPermissions.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('piPermissions.description')}</p>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={newRule}
          onChange={(event) => setNewRule(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void handleAddRule();
            }
          }}
          placeholder={t('piPermissions.placeholder')}
          className="h-9 flex-1 font-mono text-sm"
          disabled={busyRule !== null}
        />
        <Button
          type="button"
          size="sm"
          onClick={() => void handleAddRule()}
          disabled={!newRule.trim() || busyRule !== null}
          className="h-9 gap-1.5"
        >
          <Plus className="h-4 w-4" />
          {t('piPermissions.add')}
        </Button>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="py-4 text-center text-xs text-muted-foreground">{t('piPermissions.loading')}</div>
      ) : rules.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border py-5 text-center text-xs text-muted-foreground">
          {t('piPermissions.empty')}
        </div>
      ) : (
        <div className="space-y-2">
          {rules.map((rule) => (
            <div
              key={rule}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2"
            >
              <span className="min-w-0 truncate font-mono text-xs text-foreground" title={rule}>
                {rule}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void handleRemoveRule(rule)}
                disabled={busyRule !== null}
                className="h-7 px-2 text-muted-foreground hover:text-destructive"
                aria-label={t('piPermissions.removeAria', { rule })}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
