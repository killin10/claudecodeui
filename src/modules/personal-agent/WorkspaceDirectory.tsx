import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WorkspacePathField } from '@/modules/project-creation-wizard';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import { Button } from '@/shared/ui';

type Location = { displayDirectory: string; directory: string; target: string; error: string };
type Preview = { sources: string[]; source: string; target: string; files: string[]; conflicts: string[] };

/** Settings uses a separate confirmation step for moving the assistant's files and sessions. */
export function WorkspaceDirectory() {
  const { t } = useTranslation('assistant');
  const [location, setLocation] = useState<Location>();
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = Boolean(location?.target);
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const next = await assistantApi<Location>('/workspace');
        if (active) setLocation(next);
      } catch (err) {
        if (active) setError((err as Error).message);
      }
    }
    void refresh();
    const timer = pending ? setInterval(() => void refresh(), 1000) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [pending]);
  async function move(confirm: boolean) {
    setBusy(true);
    setError('');
    try {
      if (confirm && preview) {
        setLocation(
          await assistantApi<Location>('/workspace/move', {
            source: preview.source,
            target: preview.target,
            renames,
          }),
        );
        setPreview(undefined);
        setInput('');
      } else {
        setRenames({});
        setPreview(await assistantApi<Preview>('/workspace/preview', { target: input }));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-3 p-4 text-sm sm:px-5">
      <p className="break-all">{location?.displayDirectory || t('managedDirectory')}</p>
      {pending ? (
        <p role="status">
          {t('movePending')} · {location?.target}
        </p>
      ) : (
        <>
          <WorkspacePathField
            value={input}
            disabled={busy}
            onChange={(value) => {
              setInput(value);
              setPreview(undefined);
            }}
            onAdvanceToConfirm={() => void move(false)}
          />
          {preview && (
            <div className="grid gap-1 rounded-lg bg-muted p-3">
              <p className="break-all">
                {preview.source || preview.sources.join(', ') || t('managedDirectory')} → {preview.target}
              </p>
              <p>{t('moveContents')}</p>
              <ul className="max-h-40 overflow-y-auto">
                {preview.files.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
              {preview.conflicts.length > 0 && (
                <div>
                  {t('moveConflicts')} ·{' '}
                  {preview.conflicts.map((file) => (
                    <label key={file} className="mt-2 grid gap-1">
                      {file}
                      <input
                        className="rounded border bg-background p-2"
                        value={renames[file] ?? file.split('/').pop()}
                        onChange={(event) => setRenames({ ...renames, [file]: event.target.value })}
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
          <Button
            type="button"
            className="justify-self-start"
            disabled={!location || !input.trim() || busy}
            onClick={() => void move(Boolean(preview))}
          >
            {t(preview ? 'moveDirectory' : 'previewMove')}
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
