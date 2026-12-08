import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WorkspacePathField } from '@/modules/project-creation-wizard';
import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';
import { Button, Input } from '@/shared/ui';

type Location = { displayDirectory: string; directory: string; target: string; error: string };
type Preview = { sources: string[]; source: string; target: string; files: string[]; conflicts: string[] };

const handleAssistantSettingsEvent = (event: ServerEvent, triggerRefresh: () => void) => {
  if (event.kind === 'assistant_settings_changed') {
    triggerRefresh();
  }
};

function PathText({ path }: { path: string }) {
  return (
    <code dir="ltr" className="select-text font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere]">
      {path.split(/(?<=[/\\])/).map((part, index) => (
        <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
      ))}
    </code>
  );
}

function PathList({ title, paths }: { title: string; paths: string[] }) {
  if (!paths.length) return null;
  return (
    <details className="border-t py-2">
      <summary className="cursor-pointer py-1 font-medium">
        {title} <span className="ms-1 tabular-nums text-muted-foreground">({paths.length})</span>
      </summary>
      <ul className="mt-1 max-h-48 divide-y overflow-y-auto rounded-md bg-muted/50 px-3">
        {paths.map((path) => <li key={path} className="py-2"><PathText path={path} /></li>)}
      </ul>
    </details>
  );
}

function hasUnresolvedConflicts(preview: Preview, renames: Record<string, string>) {
  if (!preview.conflicts.length) return false;
  for (const file of preview.conflicts) {
    const name = renames[file];
    if (!name?.trim() || name === file.split('/').pop() || name.includes('/') ||
        ['.', '..', '.cloudcli-assistant'].includes(name)) return true;
  }
  const destinations = preview.files.map((file) => {
    const prefix = file.slice(0, file.lastIndexOf('/') + 1);
    return Object.prototype.hasOwnProperty.call(renames, file) ? prefix + renames[file] : file;
  });
  return new Set(destinations).size !== destinations.length;
}

/** Rendered by AssistantSettings to inspect and relocate the personal agent's workspace directory with conflict preview. */
export function WorkspaceDirectory() {
  const { t } = useTranslation('assistant');
  const inputId = useId();
  const inputRef = useRef('');
  const requestSeqRef = useRef(0);
  // Latest server-reported workspace path and pending move status.
  const [location, setLocation] = useState<Location>();
  // Controlled target directory path typed or browsed by the user before previewing a move.
  const [input, setInput] = useState('');
  // Pending move preview returned by the server, shown until confirmed or dismissed.
  const [preview, setPreview] = useState<Preview>();
  // Per-file rename overrides resolving filename collisions reported in `preview.conflicts`.
  const [renames, setRenames] = useState<Record<string, string>>({});
  // Disables preview/confirm controls while a workspace move request is in flight.
  const [busy, setBusy] = useState(false);
  // Displays transient load, preview, or move failure messages inline.
  const [error, setError] = useState('');
  const pending = Boolean(location?.target);

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      const next = await readApiJson<Location>(await api.personalAgent.workspace());
      if (requestSeqRef.current !== seq) return;
      setLocation(next);
    } catch (err) {
      if (requestSeqRef.current === seq) setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [refresh]);

  useRealtimePolling({
    enabled: true,
    onRefresh: refresh,
    onEvent: handleAssistantSettingsEvent,
    connectedPollMs: 0,
    disconnectedPollMs: pending ? 5_000 : 0,
    refreshOnFocus: false,
  });

  async function move(confirm: boolean, targetOverride?: string) {
    setBusy(true);
    setError('');
    try {
      if (confirm && preview) {
        const seq = ++requestSeqRef.current;
        const nextLocation = await readApiJson<Location>(
          await api.personalAgent.moveWorkspace({
            source: preview.source,
            target: preview.target,
            renames,
          }),
        );
        if (requestSeqRef.current === seq) {
          setLocation(nextLocation);
        }
        setPreview(undefined);
        setInput('');
      } else {
        setRenames({});
        setPreview(
          await readApiJson<Preview>(
            await api.personalAgent.previewWorkspaceMove(targetOverride ?? input),
          ),
        );
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const unresolved = preview && hasUnresolvedConflicts(preview, renames);

  return (
    <div className="grid min-w-0 gap-4 p-4 text-sm sm:px-5">
      {pending ? (
        <div role="status" className="grid gap-1">
          <p>{t('movePending')}</p>
          <PathText path={location?.target || ''} />
        </div>
      ) : preview ? (
        <>
          <h4 className="font-semibold">{t('confirmMove')}</h4>
          <div className="grid gap-1 rounded-lg border bg-muted/40 px-3 py-2.5">
            <p className="text-xs font-medium text-muted-foreground">{t('newDirectory')}</p>
            <PathText path={preview.target} />
          </div>
          {preview.conflicts.length > 0 && (
            <fieldset className="min-w-0 space-y-3 rounded-lg border border-amber-400/50 bg-amber-50/60 p-3 dark:bg-amber-950/20">
              <legend className="px-1 font-medium text-amber-800 dark:text-amber-300">
                {t('renameConflicts')} ({preview.conflicts.length})
              </legend>
              {preview.conflicts.map((file) => (
                <label key={file} className="grid gap-1">
                  <PathText path={file} />
                  <Input
                    dir="ltr"
                    disabled={busy}
                    value={renames[file] ?? file.split('/').pop()}
                    onChange={(event) => setRenames({ ...renames, [file]: event.target.value })}
                  />
                </label>
              ))}
            </fieldset>
          )}
          <p className="leading-relaxed text-muted-foreground">{t('moveContents')}</p>
          <div>
            <PathList title={t('sourceDirectories')} paths={[...new Set(preview.sources)]} />
            <PathList title={t('workspaceEntries')} paths={preview.files} />
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
            <Button type="button" variant="outline" disabled={busy} onClick={() => {
              setError('');
              setPreview(undefined);
            }}>
              {t('editDestination')}
            </Button>
            <Button type="button" disabled={busy || unresolved} onClick={() => void move(true)}>
              {t('confirmMove')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="grid gap-1">
            <p className="text-xs font-medium text-muted-foreground">{t('currentDirectory')}</p>
            {location?.displayDirectory ? <PathText path={location.displayDirectory} /> : t('managedDirectory')}
          </div>
          <div className="grid gap-1.5">
            <label htmlFor={inputId} className="font-medium">{t('newDirectory')}</label>
            <WorkspacePathField
              inputId={inputId}
              value={input}
              disabled={busy}
              onChange={(nextValue) => {
                inputRef.current = nextValue;
                setInput(nextValue);
              }}
              onAdvanceToConfirm={() => void move(false, inputRef.current)}
            />
          </div>
          <Button type="button" className="justify-self-start" disabled={!location || !input.trim() || busy}
            onClick={() => void move(false)}>
            {t('previewMove')}
          </Button>
        </>
      )}
      {(error || location?.error) && (
        <p role="alert" className="text-destructive">
          {error || location?.error}
        </p>
      )}
    </div>
  );
}
