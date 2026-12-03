import { createClientToken } from '@/shared/utils';
import { useEffect, useState } from 'react';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { AgentSettings } from '@shared/personal-agent';

/** The main workspace and task detail reuse the executor's cloud model catalog. */
export function ModelSelect({ value, change }: { value: string; change: (value: string) => void }) {
  const [models, setModels] = useState<{ value: string; label: string }[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void assistantApi<{ OPTIONS: typeof models }>('/models')
      .then((result) => {
        if (active) setModels(result.OPTIONS);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <label className="block text-sm">
      OpenCode 云模型
      <select
        className="mt-1 block max-w-full rounded-lg border bg-background p-2"
        value={value}
        onChange={(event) => change(event.target.value)}
      >
        <option value="">执行器默认模型</option>
        {value && !models.some((m) => m.value === value) && <option>{value}</option>}
        {models.map((model) => (
          <option key={model.value} value={model.value}>
            {model.label || model.value}
          </option>
        ))}
      </select>
      {error && <span role="alert">{error}</span>}
    </label>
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
          <ModelSelect value={settings.model} change={(model) => save({ ...settings, model })} />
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
                setNotice('已保存，下一轮生效。');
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
