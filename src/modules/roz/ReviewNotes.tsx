import { Check, MessageSquareText, Pencil, Plus, Trash2, X } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { SAFARI_IME_RACE_WINDOW_MS } from '@/shared/constants';
import { copyTextToClipboard, createClientToken } from '@/shared/utils';

type Note = {
  id: string; anchor: string; body: string;
  source: { title: string; section: string; excerpt: string; quote?: string }
    | { path: string; line: number; code: string };
};

const Notes = createContext<{
  notes: Note[]; editing?: Note; start: (note: Note) => void; cancel: () => void;
  save: (note: Note) => void; remove: (id: string) => void;
} | null>(null);

/** TaskDiffDrawer counts saved comments across all lines without walking the patch. */
function fileNoteCounts(notes: Note[]) {
  const counts = new Map<string, number>();
  for (const { source } of notes) {
    if ('path' in source) counts.set(source.path, (counts.get(source.path) ?? 0) + 1);
  }
  return counts;
}

function load(key: string, fallback: Note[] = []): Note[] {
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(rows) ? rows.filter(n => n && typeof n.id === 'string' && typeof n.anchor === 'string' &&
      typeof n.body === 'string' && n.source && typeof n.source === 'object' && ('path' in n.source
      ? typeof n.source.path === 'string' && Number.isInteger(n.source.line) && typeof n.source.code === 'string'
      : typeof n.source.title === 'string' && typeof n.source.section === 'string' && typeof n.source.excerpt === 'string'
        && (!n.source.quote || typeof n.source.quote === 'string'))) : [];
  } catch { return fallback; }
}

const FENCE_LANGUAGES = new Map([
  ['java', 'java'], ['ts', 'ts'], ['tsx', 'ts'], ['js', 'js'], ['jsx', 'jsx'], ['py', 'python'],
  ['go', 'go'], ['kt', 'kotlin'], ['json', 'json'], ['yaml', 'yaml'], ['yml', 'yaml'], ['sh', 'sh'],
  ['css', 'css'], ['html', 'html'], ['md', 'markdown'], ['sql', 'sql'],
]);

function codeExcerpt(path: string, code: string) {
  // ReviewLine stores the raw patch, including one column for +, - or context.
  const lines = code.split(/\r?\n/).map(line => line.replace(/^[ +\-]/, ''));
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.search(/\S/)));
  const snippet = lines.map(line => line.slice(indent)).join('\n');
  const fence = '`'.repeat(Math.max(2, ...(snippet.match(/`+/g) ?? []).map(run => run.length)) + 1);
  const extension = /\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? '';
  return `${fence}${FENCE_LANGUAGES.get(extension) ?? ''}\n${snippet}\n${fence}`;
}

function quoteExcerpt(text: string) {
  // Selected text is already rendered. Don't parse its indentation or block markers again.
  return text.split(/\r?\n/).map(line => '> ' + line.trimStart()
    .replace(/^([>#+*`~_=-])/, '\\$1')
    .replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2')).join('\n');
}

function formatNote({ source, body }: Note, number: number, suggestion: string) {
  const code = 'path' in source;
  const heading = code ? '`' + source.path.replace(/`/g, 'ˋ') + ':' + source.line + '`'
    : [source.title, source.section].filter(Boolean).join(' · ');
  const excerpt = code ? codeExcerpt(source.path, source.code) : quoteExcerpt(source.quote || source.excerpt);
  // Keep the number inline so each excerpt can use the full bubble width outside a list.
  return `**${number}.** ${heading}\n\n${excerpt}\n\n**${suggestion}**：${body}`;
}

const primary = 'rounded-lg bg-primary px-3 py-2 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50';

/** Roz review surfaces share saved notes per account and task, but never the live editor. */
export function ReviewNotes({ taskId, children, onFill, standalone }: {
  taskId: string; children: (editing: boolean, counts: ReadonlyMap<string, number>) => ReactNode; standalone: boolean;
  onFill?: (markdown: string) => void | boolean;
}) {
  const { owner } = useMainPresence();
  const { t } = useTranslation('roz');
  const key = `roz:notes:v1:${owner}:${taskId}`;
  // The parent keys this provider by task. Switching tabs never reloads a different draft.
  const [notes, setNotes] = useState(() => load(key));
  // One open editor prevents switching anchors from silently dropping typed text.
  const [editing, edit] = useState<Note>();
  // Keep preview and clear confirmation inside the drawer, away from chat send shortcuts.
  const [panel, setPanel] = useState<'preview' | 'clear'>();
  // Retain the preview for retry or manual copy if storage or the clipboard is blocked.
  const [result, setResult] = useState<'copied' | 'failed'>();
  const dialog = useRef<HTMLDialogElement>(null);
  const unsynced = useRef(false);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== null && event.key !== key) return;
      if (event.storageArea && event.storageArea !== localStorage) return;
      // A delayed event may already have been superseded. Never echo it back to other tabs.
      const current = load(key);
      setNotes(current);
      setResult(undefined);
      if (!current.length) setPanel(undefined);
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key]);
  function update(apply: (current: Note[]) => Note[]) {
    // Rebase on the latest snapshot even if the corresponding storage event is still queued.
    const next = apply(unsynced.current ? notes : load(key, notes));
    setNotes(next);
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      unsynced.current = false;
    } catch { unsynced.current = true; }
  }
  useEffect(() => {
    if (panel) dialog.current?.showModal?.();
  }, [panel]);
  const markdown = panel === 'preview' ? [
    `**${t('feedback')}**`, ...notes.map((note, i) => formatNote(note, i + 1, t('noteSuggestion'))),
  ].join('\n\n') : '';
  function save(note: Note) {
    update(prev => prev.some(n => n.id === note.id) ? prev.map(n => n.id === note.id ? note : n) : [...prev, note]);
    edit(undefined);
  }
  function start(note: Note) {
    if (editing) { document.querySelector<HTMLTextAreaElement>('[data-roz-editor]')?.focus(); return; }
    edit(note);
  }
  if (!onFill && !standalone) return <>{children(false, new Map())}</>;
  return <Notes.Provider value={{ notes, editing, start, cancel: () => edit(undefined), save,
    remove: id => update(prev => prev.filter(n => n.id !== id)) }}>
    {children(!!editing, fileNoteCounts(notes))}
    <footer className="shrink-0 bg-card px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 text-xs sm:text-sm">
      <div className="mx-auto flex max-w-[52rem] flex-wrap items-center gap-2 rounded-xl border bg-card p-2.5 shadow-md">
        <MessageSquareText size={16} className="text-primary" /><b>{t('noteCount', { count: notes.length })}</b>
        <button type="button" className="p-1 text-muted-foreground disabled:opacity-50" disabled={!notes.length || !!editing} onClick={() => setPanel('clear')}>{t('clearNotes')}</button>
        <button type="button" className={`${primary} ms-auto max-sm:w-full`} disabled={!notes.length || !!editing} onClick={() => { setResult(undefined); setPanel('preview'); }}>{t('previewNotes')}</button>
        {editing && <span className="text-xs text-muted-foreground">{t('unsavedNote')}</span>}
      </div>
    </footer>
    {panel && <dialog ref={dialog} aria-label={t(panel === 'clear' ? 'clearNotes' : 'feedback')}
      className="fixed inset-0 z-10 m-auto max-h-[85dvh] w-[min(94vw,44rem)] overflow-auto rounded-2xl border bg-card p-5 text-sm text-foreground shadow-xl backdrop:bg-black/35"
      onCancel={() => setPanel(undefined)} onKeyDown={e => e.stopPropagation()}>
      <h3 className="font-semibold">{t(panel === 'clear' ? 'clearNotes' : 'feedback')} · {t('noteCount', { count: notes.length })}</h3>
      {panel === 'preview' && <><p className="my-3 text-muted-foreground">{t('previewHint')}</p>
        <pre className="max-h-[55dvh] overflow-auto whitespace-pre-wrap rounded-lg border bg-background p-3 text-xs leading-relaxed [overflow-wrap:anywhere]">{markdown}</pre></>}
      {panel === 'preview' && result === 'failed' && <p role="alert" className="text-destructive">{t('feedbackError')}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
        <button type="button" onClick={() => setPanel(undefined)}>{t('common:buttons.cancel')}</button>
        {standalone && panel === 'preview' && <button type="button" className="inline-flex items-center gap-1 rounded-lg border px-3 py-2"
          onClick={async () => setResult(await copyTextToClipboard(markdown) ? 'copied' : 'failed')}>
          {result === 'copied' && <Check size={16} />}{t('copyFeedback')}
        </button>}
        {panel === 'clear' ? <button type="button" className={primary} onClick={() => {
          setPanel(undefined);
          update(() => []);
        }}>{t('common:buttons.confirm')}</button> : <button type="button" className={primary} disabled={!onFill} onClick={() => {
          if (onFill?.(markdown) === false) {
            setResult('failed');
            return;
          }
          update(() => []);
          setPanel(undefined);
        }}>{t(!onFill ? 'threadReadOnly' : standalone ? 'returnFeedback' : 'fillNotes')}</button>}
      </div>
    </dialog>}
  </Notes.Provider>;
}

function Cards({ anchor }: { anchor: string }) {
  const { t } = useTranslation('roz');
  const { notes, editing, save, start, remove, cancel } = useContext(Notes)!;
  const current = editing?.anchor === anchor ? editing : undefined;
  const original = notes.find(n => n.id === current?.id);
  return <>
    {notes.filter(n => n.anchor === anchor && n !== original).map(n => <div key={n.id} className="roz-note not-prose">
      <div className="flex items-center gap-2 text-xs text-primary"><MessageSquareText size={14} />{t('note')}
        <button type="button" className="ms-auto p-1" aria-label={t('editNote')} onClick={() => start(n)}><Pencil size={14} /></button>
        <button type="button" className="p-1 text-destructive" aria-label={t('deleteNote')} onClick={() => remove(n.id)}><Trash2 size={14} /></button>
      </div>
      {'quote' in n.source && n.source.quote && <div className="roz-quote">{n.source.quote}</div>}
      <div className="whitespace-pre-wrap">{n.body}</div>
    </div>)}
    {current && <Editor note={current} existing={!!original} save={save} cancel={cancel} />}
  </>;
}

function Editor({ note, existing, save, cancel }: { note: Note; existing: boolean; save: (n: Note) => void; cancel: () => void }) {
  const { t } = useTranslation('roz');
  // Keep typing local so a large patch and its other comments do not re-render per keystroke.
  const [body, setBody] = useState(note.body);
  // Removing the quote affects the saved note only after explicit confirmation.
  const [source, setSource] = useState(note.source);
  // Safari can dispatch compositionend just before the Enter that picked a candidate.
  const lastCompositionEnd = useRef(-Infinity);
  const submit = () => { if (body.trim()) save({ ...note, source, body: body.trim() }); };
  return <div className="roz-note not-prose !border-primary !bg-card ring-2 ring-primary/10">
    {'quote' in source && source.quote && <div className="roz-quote flex gap-2"><span className="flex-1">{source.quote}</span>
      <button type="button" aria-label={t('clearQuote')} onClick={() => setSource({ ...source, quote: undefined })}><X size={14} /></button></div>}
    <textarea autoFocus data-roz-editor rows={2} className="w-full resize-y bg-transparent py-1 outline-none" aria-label={t('noteBody')}
      placeholder={t('noteSuggestion')} value={body} onChange={e => setBody(e.target.value)}
      onCompositionEnd={() => { lastCompositionEnd.current = performance.now(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === 'Escape') cancel();
        if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
        if (performance.now() - lastCompositionEnd.current < SAFARI_IME_RACE_WINDOW_MS) return;
        e.preventDefault();
        submit();
      }} />
    <div className="flex justify-end gap-3 text-xs">
      <button type="button" onClick={cancel}>{t('common:buttons.cancel')}</button>
      <button type="button" className={primary} disabled={!body.trim()} onClick={submit}>{t(existing ? 'common:buttons.save' : 'saveNote')}</button>
    </div>
  </div>;
}

/** TaskDiffDrawer uses the side, line and snippet so a shifted patch never silently inherits a comment. */
export function ReviewLine({ path, before, after, raw }: {
  path: string; before: number | null; after: number | null; raw: string;
}) {
  const store = useContext(Notes);
  const { t } = useTranslation('roz');
  const line = after ?? before!;
  const code = raw.slice(0, 320);
  const anchor = JSON.stringify([path, line, code]);
  return <><div className={`roz-diff-line ${code[0] === '+' ? 'add' : code[0] === '-' ? 'del' : ''}`}>
    <button type="button" disabled={!store} aria-label={`${t('addNote')} · ${code[0] === '-' ? '−' : code[0]}${line}`}
      onClick={() => store?.start({ id: createClientToken(), anchor, source: { path, line, code }, body: '' })}>
      {store ? <Plus size={15} /> : <i />}<span>{before}</span><span>{after}</span>
    </button>
    <span>{raw[0]}</span><code>{raw.slice(1)}</code>
  </div>{store && <Cards anchor={anchor} />}</>;
}

/** TaskMarkdown wraps only reviewable blocks. Selection stays native and is never written into the document. */
export function ReviewBlock({ anchor, title, children }: { anchor: string; title: string; children: ReactNode }) {
  const store = useContext(Notes);
  const { t } = useTranslation('roz');
  const block = useRef<HTMLDivElement>(null);
  // Hold only the transient selection action, not a persistent DOM range.
  const [selection, select] = useState<{ quote: string; left: number; top: number; portal: HTMLElement }>();
  useEffect(() => {
    if (!selection) return;
    const hide = () => select(undefined);
    const outside = (e: PointerEvent) => { if (!(e.target as Element).closest('[data-quote-note]')) hide(); };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); hide(); }
    };
    const change = () => { if (window.getSelection()?.toString() !== selection.quote) hide(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('selectionchange', change);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('selectionchange', change);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [selection]);
  if (!store) return <>{children}</>;
  function selected(e: MouseEvent) {
    if (e.button || window.matchMedia('(max-width: 920px), (hover: none), (pointer: coarse)').matches) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount !== 1 || !sel.toString().trim()) return;
    const range = sel.getRangeAt(0);
    const closest = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-note-body]');
    if (closest(range.startContainer) !== block.current || closest(range.endContainer) !== block.current) return;
    if (range.cloneContents().querySelector('.roz-note, .roz-add-note')) return;
    const rect = range.getBoundingClientRect();
    // Only the top-layer dialog makes body inert. In the split, avoid ancestor layout containment.
    const portal = block.current?.closest<HTMLDialogElement>('dialog[aria-modal="true"]') ?? document.body;
    select({ quote: sel.toString(), portal, left: Math.max(8, Math.min(innerWidth - 200, rect.left)),
      top: rect.top > 46 ? rect.top - 40 : rect.bottom + 5 });
  }
  function begin(quote?: string) {
    const node = block.current!;
    const headings = node.closest('article')?.querySelectorAll('h1,h2,h3,h4,h5,h6');
    let section = '';
    for (const heading of headings ?? []) {
      if (!node.contains(heading) && !(node.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_PRECEDING)) break;
      section = heading.textContent ?? '';
    }
    const copy = node.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.roz-note,button').forEach(el => el.remove());
    const excerpt = (copy.textContent ?? '').trim().slice(0, 280);
    store?.start({ id: createClientToken(), anchor, source: { title, section, excerpt, quote }, body: '' });
    select(undefined);
  }
  return <div className="roz-review-block" data-selecting={selection ? true : undefined}>
    <button type="button" className="roz-add-note not-prose" aria-label={t('addNote')} onClick={() => begin()}>
      <Plus size={14} /><span>{t('note')}</span>
    </button>
    <div ref={block} data-note-body onMouseUp={selected}>{children}</div>
    {selection && createPortal(<button type="button" data-quote-note className="not-prose fixed z-[110] flex select-none items-center gap-1 rounded-lg border border-primary/30 bg-card px-2 py-1.5 text-xs text-primary shadow-lg"
      style={{ left: selection.left, top: selection.top }} onMouseDown={e => e.preventDefault()}
      onClick={() => { window.getSelection()?.removeAllRanges(); begin(selection.quote); }}><Plus size={15} />{t('quoteNote')}</button>, selection.portal)}
    <Cards anchor={anchor} />
  </div>;
}
