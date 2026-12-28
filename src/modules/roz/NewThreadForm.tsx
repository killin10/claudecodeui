import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { RozThread } from '@shared/roz';
import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import { ROZ_THREAD_ID } from '@/shared/constants';

/** The sidebar and Roz management menu can both start a blank conversation in place. */
export function NewThreadForm({ created }: { created: (id: string) => void }) {
  const { t } = useTranslation('roz');
  const { threadChanged } = useMainPresence();
  // Preserve the optional title on failure so an identical retry reuses the command token.
  const [name, setName] = useState('');
  // Keep the form open for recoverable errors and block repeated submissions.
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle');
  const flight = useRef<AbortController>();
  const command = useRef<{ title: string; clientToken: string }>();
  useLayoutEffect(() => () => flight.current?.abort(), []);
  async function submit() {
    if (flight.current) return;
    const title = name.trim();
    if (command.current?.title !== title) command.current = { title, clientToken: createClientToken() };
    const controller = new AbortController();
    flight.current = controller;
    setStatus('saving');
    try {
      const result = await readApiJson<RozThread>(await api.roz.createThread(command.current, { signal: controller.signal }));
      if (controller.signal.aborted) return;
      if (!ROZ_THREAD_ID.test(result.id)) throw new Error();
      threadChanged?.(result);
      created(result.id);
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    } finally {
      flight.current = undefined;
    }
  }
  return <form className="space-y-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <label className="block">{t('followupTitle')}
      <input className="mt-1 w-full rounded-lg border bg-background px-3 py-2" value={name} dir="auto"
        autoFocus placeholder={t('threadAuto')} disabled={status === 'saving'}
        onChange={e => setName(Array.from(e.target.value).slice(0, 48).join(''))} />
    </label>
    {status === 'error' && <p role="alert" className="text-destructive">{t('followupConflict')}</p>}
    <button className="rounded-lg bg-foreground px-3 py-2 text-sm font-medium text-background disabled:opacity-50"
      disabled={status === 'saving'}>{t('threadNew')}</button>
  </form>;
}
