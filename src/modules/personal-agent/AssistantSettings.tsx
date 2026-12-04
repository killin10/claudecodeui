import { useEffect, useState } from 'react';

import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { ProviderModelsDefinition } from '@/shared/types';
import { assistantProviders, type AgentExecution, type AgentSettings } from '@shared/personal-agent';

/** Settings and task details share the executor catalog and its model-specific effort levels. */
export function ExecutionSelect({
  value,
  change,
}: {
  value: AgentExecution;
  change: (value: AgentExecution) => void;
}) {
  const [catalog, setCatalog] = useState<ProviderModelsDefinition>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void assistantApi<ProviderModelsDefinition>('/models?provider=' + value.provider)
      .then((result) => {
        if (active) setCatalog(result);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [value.provider]);
  const model = catalog?.OPTIONS.find((item) => item.value === (value.model || catalog.DEFAULT));
  const efforts = model?.effort?.values.filter((level) => level.value !== 'default') ?? [];
  const style = 'mt-1 block w-full rounded-lg border bg-background p-2';
  return (
    <div className="grid gap-3 text-sm sm:grid-cols-3">
      <label>
        执行器
        <select
          className={style}
          value={value.provider}
          onChange={(event) =>
            change({
              provider: event.target.value as AgentExecution['provider'],
              model: '',
              effort: '',
            })
          }
        >
          {Object.entries(assistantProviders).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        模型
        <select
          className={style}
          disabled={!catalog}
          value={value.model}
          onChange={(event) => change({ provider: value.provider, model: event.target.value, effort: '' })}
        >
          <option value="">执行器默认{catalog?.DEFAULT && ' · ' + catalog.DEFAULT}</option>
          {value.model && !catalog?.OPTIONS.some((item) => item.value === value.model) && (
            <option>{value.model}</option>
          )}
          {catalog?.OPTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label || item.value}
            </option>
          ))}
        </select>
      </label>
      <label>
        推理强度（effort）
        <select
          className={style}
          disabled={!efforts.length}
          value={value.effort}
          onChange={(event) =>
            change({ provider: value.provider, model: value.model, effort: event.target.value })
          }
        >
          <option value="">模型默认</option>
          {value.effort && !efforts.some((level) => level.value === value.effort) && (
            <option>{value.effort}</option>
          )}
          {efforts.map((level) => (
            <option key={level.value}>{level.value}</option>
          ))}
        </select>
      </label>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

/** AssistantPage mounts this editor on demand, with changes taking effect on the next turn. */
export function AssistantSettings() {
  const [settings, save] = useState<AgentSettings>();
  const [notice, setNotice] = useState('');
  useEffect(() => {
    void assistantApi<AgentSettings>('/settings')
      .then(save)
      .catch((err) => setNotice(err.message));
  }, []);
  return (
    <section className="space-y-4">
      {settings && (
        <>
          <ExecutionSelect
            key={settings.provider}
            value={settings}
            change={(selection) => {
              save({ ...settings, ...selection });
              setNotice('');
            }}
          />
          {(
            [
              ['instructions', '全局提示词'],
              ['profile', '个人资料'],
              ['memory', '已保存的记忆'],
            ] as const
          ).map(([key, label]) => (
            <label className="block text-sm" key={key}>
              {label}
              <textarea
                className="mt-1 block w-full rounded-lg border bg-background p-2"
                value={settings[key]}
                onChange={(event) => save({ ...settings, [key]: event.target.value })}
              />
            </label>
          ))}
          <button
            className="rounded-lg bg-primary px-3 py-2 text-primary-foreground"
            onClick={async () => {
              try {
                await assistantApi('/settings', { ...settings, requestId: createClientToken() });
                setNotice('已保存，主对话下一轮和新建任务会使用这些设置。');
              } catch (err) {
                setNotice((err as Error).message);
              }
            }}
          >
            保存设置
          </button>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
