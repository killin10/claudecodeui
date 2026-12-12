import type { RozDigestEvent, RozDigestItem } from '@shared/roz';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui';

/** Settings detail panel: expanded rows keep their identity across background refreshes. */
export function DigestDetails({items, events, filter, select, busy, canRun, act}: {
  items: RozDigestItem[]; events: RozDigestEvent[]; filter: string; select: (key: string) => void;
  busy: boolean; canRun: boolean; act: (id: string, action: 'rerun' | boolean | null) => void;
}) {
  const { t } = useTranslation('roz');
  const labels: Record<string,string> = {all:'digestAll',pending:'indexPending',failed:'indexFailed',ready:'indexReady',
    excluded:'digestExcluded',events:'digestEvents',partial:'digestPartial',skipped:'digestSkipped',rate_limited:'hourlyQuota'};
  return <div className="min-w-0 space-y-3 p-4 pt-0 text-sm">
    <select aria-label={t('digestDetails')} className="max-w-full rounded border bg-background p-2" value={filter} onChange={e => select(e.target.value)}>
      {['all','pending','failed','ready','excluded','events'].map(key => <option key={key} value={key}>{t(labels[key])}</option>)}
    </select>
    {filter==='events' ? <ul className="divide-y">{events.map((e,i) => <li key={`${e.at}-${i}`} className="break-words py-2">
      <strong>{e.title}</strong> · {e.provider} · {t(labels[e.outcome])} · {e.cursor} / {e.total}
      <div className="text-xs text-muted-foreground">{new Date(e.at).toLocaleString()} · {e.durationMs} ms · {e.model ?? e.mode ?? '—'} {e.reason}</div>
    </li>)}</ul> : items.map(item => <details key={item.sessionId} className="min-w-0 rounded border p-3">
      <summary className="cursor-pointer break-words"><strong>{item.title}</strong> · {item.provider} · {t(labels[item.status])}
        {item.excludeReason && <span className="ms-2 rounded bg-muted px-2 py-0.5 text-xs">{t('digestReason_' + item.excludeReason)}</span>}</summary>
      <div className="mt-3 space-y-2 break-words">
        <p className="whitespace-pre-wrap">{item.summary || '—'}</p>
        {([['digestTopics',item.topics],['digestDecisions',item.decisions],['outputs',item.artifacts],['digestOpen',item.openItems]] as const).map(([label,values]) =>
          <div key={label}><strong>{t(label)}</strong>{values.length ? <ul className="list-inside list-disc">{values.map((v,i) => <li key={i}>{v}</li>)}</ul> : ' —'}</div>)}
        <p>{t('model')}: {item.modelUsed ?? '—'} · {t('digestMessages')}: {item.sourceMsgCount}</p>
        <p>{t('latestUpdate')}: {item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '—'}</p>
        {item.lastError && <p className="text-destructive">{item.lastError}</p>}
        {item.nextRetryAt && <p>{t('digestRetryAt')}: {new Date(item.nextRetryAt).toLocaleString()}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <a className="underline" href={item.link}>{t('openSession')}</a>
          <Button type="button" size="sm" variant="outline" disabled={busy || item.excluded || !canRun} onClick={() => act(item.sessionId,'rerun')}>{t('digestRerun')}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => act(item.sessionId,!item.excluded)}>{t(item.excluded ? 'digestIncludeSession' : 'digestIgnore')}</Button>
          {item.excludeOverride != null && <Button type="button" size="sm" variant="outline" disabled={busy}
            onClick={() => act(item.sessionId,null)}>{t('digestFollowRules')}</Button>}
        </div>
      </div>
    </details>)}
    {!(filter==='events' ? events : items).length && <p className="text-muted-foreground">{t('digestEmpty')}</p>}
  </div>;
}
