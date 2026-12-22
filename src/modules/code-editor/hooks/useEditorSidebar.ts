import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { WORKSPACE_SPLIT_MEDIA } from '@/shared/constants';
import type { Project, CodeEditorDiffInfo, CodeEditorFile, FileTreeNode, WorkspaceFilePanel } from '@/shared/types';
import type { createSessionLru } from '@/shared/utils';

const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/$/, '');
const fileName = (path: string) => normalize(path).split('/').pop() || path;

// A speculative read of a missing file generates a browser-level 404 even if
// caught. Only reopen exact entries from a fresh tree, never a basename match.
async function listedFile(projectId: string, root: string, path: string, signal: AbortSignal) {
  const ref = normalize(path);
  const target = /^(?:\/|[A-Za-z]:\/)/.test(ref) ? ref : root + '/' + ref.replace(/^\.\//, '');
  let treeProject = projectId;
  if (!target.startsWith(root + '/')) {
    // Roz output links can point into another registered workspace. Validate
    // there, but keep the original editor's project for its read/write policy.
    const projects = await readApiJson<Project[]>(await api.projects());
    const match = projects.filter(p => target.startsWith(normalize(p.fullPath) + '/'))
      .sort((a, b) => b.fullPath.length - a.fullPath.length)[0];
    if (!match || signal.aborted) return false;
    treeProject = match.projectId;
  }
  const nodes = await readApiJson<FileTreeNode[]>(await api.getFiles(treeProject, { signal }));
  const contains = (items: FileTreeNode[]): boolean => items.some(node =>
    node.type === 'file' ? !node.isSymlink && normalize(node.path) === target : contains(node.children ?? []));
  return contains(nodes);
}

type UseEditorSidebarOptions = {
  selectedProject: Project | null;
  isMobile: boolean;
  initialWidth?: number;
  concealed?: boolean;
  explicitOpen?: boolean;
} & (
  | { panelKey?: undefined; workspacePanels?: undefined }
  | { panelKey: string | null; workspacePanels: ReturnType<typeof createSessionLru<WorkspaceFilePanel>> }
);

export const useEditorSidebar = ({
  selectedProject,
  isMobile,
  initialWidth = 600,
  panelKey,
  workspacePanels,
  concealed = false,
  explicitOpen = false,
}: UseEditorSidebarOptions) => {
  const { t } = useTranslation('codeEditor');
  const [editingFile, setEditingFile] = useState<CodeEditorFile | null>(null);
  const [editorWidth, setEditorWidth] = useState(initialWidth);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [hasManualWidth, setHasManualWidth] = useState(false);
  const resizeHandleRef = useRef<HTMLDivElement | null>(null);
  // Keep the synchronous file and navigation guards current without waking
  // memoised chat and tree consumers on every edit.
  const hasUnsavedChangesRef = useRef(false);
  // The open file, mirrored for the same reason: `handleFileOpen` has to know
  // which file is on screen without re-creating itself whenever it changes.
  const editingFileRef = useRef<CodeEditorFile | null>(null);

  const activeKey = useRef(panelKey);
  const pending = useRef<AbortController | null>(null);
  const projectId = selectedProject?.projectId;
  const root = normalize(selectedProject?.fullPath || selectedProject?.path || '');

  const confirmLeave = useCallback(() => {
    if (!hasUnsavedChangesRef.current) return true;
    if (!window.confirm(t('unsavedChanges.confirmClose'))) return false;
    // Sidebar selection and the subsequent router transition share one decision.
    hasUnsavedChangesRef.current = false;
    return true;
  }, [t]);

  const resetEditor = useCallback(() => {
    pending.current?.abort();
    editingFileRef.current = null;
    setEditingFile(null);
    setEditorExpanded(false);
    setIsResizing(false);
  }, []);

  // A resize can cancel an in-flight restore, but is not a new session visit.
  const mobile = useRef(isMobile);
  useLayoutEffect(() => {
    mobile.current = isMobile;
    if (isMobile) pending.current?.abort();
  }, [isMobile]);

  useLayoutEffect(() => {
    if (panelKey === undefined) return;
    if (activeKey.current !== panelKey) {
      if (!confirmLeave()) return;
      activeKey.current = panelKey;
      resetEditor();
      setEditorWidth(initialWidth);
      setHasManualWidth(false);
    }
    if (concealed && !hasUnsavedChangesRef.current) resetEditor();
    if (!panelKey || !projectId || concealed || editingFileRef.current) return;
    if (explicitOpen) {
      // Router state is consumed before a relative reference finishes resolving.
      // Retire the old selection now, but never clear a live, possibly dirty buffer.
      workspacePanels.delete(panelKey);
      return;
    }
    if (mobile.current || !window.matchMedia(WORKSPACE_SPLIT_MEDIA).matches) return;

    const saved = workspacePanels.get(panelKey);
    if (!saved) return;
    if (saved.projectId !== projectId) {
      workspacePanels.delete(panelKey);
      return;
    }
    const request = new AbortController();
    pending.current = request;
    const { signal } = request;
    void listedFile(projectId, root, saved.path, signal).then(found => {
      if (signal.aborted || !window.matchMedia(WORKSPACE_SPLIT_MEDIA).matches) return;
      if (!found) {
        workspacePanels.delete(panelKey);
        return;
      }
      const file: CodeEditorFile = {
        name: fileName(saved.path), path: saved.path, projectId, line: saved.line,
        onRestoreFailure: status => {
          if (editingFileRef.current?.onRestoreFailure !== file.onRestoreFailure) return;
          // A reload can interrupt the read after validation. Only a definitive
          // rejection means we should forget the file on the next visit.
          if (status === 400 || status === 403 || status === 404) workspacePanels.delete(panelKey);
          resetEditor();
        },
      };
      editingFileRef.current = file;
      setEditingFile(file);
      setEditorWidth(saved.editorWidth);
      setHasManualWidth(true);
      setEditorExpanded(saved.editorExpanded);
    }).catch(() => { /* An unavailable tree isn't evidence of deletion. */ });
    return () => request.abort();
  }, [panelKey, workspacePanels, projectId, root, initialWidth, concealed, explicitOpen, confirmLeave, resetEditor]);

  useLayoutEffect(() => {
    // A key transition resets the ref before this commit's old file can be
    // associated with the destination. Never serialize drag frames or diffs.
    if (!panelKey || activeKey.current !== panelKey || !editingFile || editingFileRef.current !== editingFile
      || isResizing || concealed) return;
    if (!editingFile.projectId || editingFile.diffInfo) {
      workspacePanels.delete(panelKey);
      return;
    }
    workspacePanels.set(panelKey, {
      kind: 'file', projectId: editingFile.projectId, path: editingFile.path,
      line: editingFile.line ?? null, editorWidth, editorExpanded,
    });
  }, [panelKey, workspacePanels, editingFile, editorWidth, editorExpanded, isResizing, concealed]);

  useLayoutEffect(() => () => { editingFileRef.current = null; }, []);

  const handleUnsavedChangesChange = useCallback((hasUnsavedChanges: boolean) => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, []);

  // Returns whether the file was opened, i.e. false when the user kept the
  // unsaved buffer, so callers can skip follow-ups such as switching tabs.
  const handleFileOpen = useCallback(
    (filePath: string, diffInfo: CodeEditorDiffInfo | null = null, line: number | null = null): boolean => {
      // A resolver may finish after its source session has already left.
      if (activeKey.current !== panelKey) return false;
      // Only the open file of the same project (nested projects share absolute
      // paths) without a diff payload reuses the buffer; any other open reloads
      // it and would lose unsaved edits, so it asks like closing does.
      const openFile = editingFileRef.current;
      const reusesBuffer = openFile !== null
        && openFile.path === filePath
        && openFile.projectId === selectedProject?.projectId
        && !openFile.diffInfo
        && !diffInfo;
      if (
        openFile !== null
        && !reusesBuffer
        && hasUnsavedChangesRef.current
        // No inline fallback here on purpose: CodeEditor's `requestClose` owns
        // the one for this key, and two copies would eventually disagree.
        && !window.confirm(t('unsavedChanges.confirmClose'))
      ) {
        return false;
      }

      pending.current?.abort();
      const file = {
        name: fileName(filePath),
        // Re-targeting a line must not change the document loader's dependencies.
        onRestoreFailure: reusesBuffer ? openFile.onRestoreFailure : undefined,
        path: filePath,
        // DB projectId is forwarded to the editor so it can read/save files
        // via `/api/file-tree/projects/:projectId/file` endpoints.
        projectId: selectedProject?.projectId,
        diffInfo,
        line,
      };
      editingFileRef.current = file;
      setEditingFile(file);
      return true;
    },
    [panelKey, selectedProject?.projectId, t],
  );

  const handleCloseEditor = useCallback(() => {
    if (panelKey && !concealed) workspacePanels.delete(panelKey);
    resetEditor();
  }, [panelKey, workspacePanels, concealed, resetEditor]);

  const handleToggleEditorExpand = useCallback(() => {
    setEditorExpanded((previous) => !previous);
  }, []);

  const handleResizeStart = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isMobile) {
        return;
      }

      // Until the first drag, a fill-space tab (Files) lays the editor out with
      // flex and never writes `editorWidth`, which still holds `initialWidth`.
      // Seed it with the width on screen so switching to the fixed-width layout
      // doesn't snap the editor to the default before the pointer moves. Both
      // updates land in the same render, so the stale width is never painted.
      const editorPane = resizeHandleRef.current?.nextElementSibling;
      if (editorPane instanceof HTMLElement) {
        setEditorWidth(editorPane.getBoundingClientRect().width);
      }

      // After first drag interaction, the editor width is user-controlled.
      setHasManualWidth(true);
      setIsResizing(true);
      event.preventDefault();
    },
    [isMobile],
  );

  useEffect(() => {
    if (!isResizing) {
      return undefined;
    }

    // `editorWidth` is read by WorkspaceMain, so every commit re-renders the
    // whole workspace including the chat transcript. A high-polling-rate mouse
    // fires several mousemove events per frame, so the width is coalesced to one
    // commit per frame — the same visual result for a fraction of the renders.
    let pendingWidth: number | null = null;
    let frameHandle: number | null = null;

    const commitPendingWidth = () => {
      frameHandle = null;
      if (pendingWidth !== null) {
        setEditorWidth(pendingWidth);
        pendingWidth = null;
      }
    };

    const handleMouseMove = (event: globalThis.MouseEvent) => {
      // Get the main container (parent of EditorSidebar's parent) that contains both left content and editor
      const editorContainer = resizeHandleRef.current?.parentElement;
      const mainContainer = editorContainer?.parentElement;
      if (!mainContainer) {
        return;
      }

      const containerRect = mainContainer.getBoundingClientRect();
      // Calculate new editor width: distance from mouse to right edge of main container
      const newWidth = containerRect.right - event.clientX;

      const minWidth = 300;
      const maxWidth = containerRect.width * 0.8;

      if (newWidth >= minWidth && newWidth <= maxWidth) {
        pendingWidth = newWidth;
        if (frameHandle === null) {
          frameHandle = requestAnimationFrame(commitPendingWidth);
        }
      }
    };

    const handleMouseUp = () => {
      setIsResizing(false);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    return () => {
      if (frameHandle !== null) {
        cancelAnimationFrame(frameHandle);
      }
      // Land on the last position the pointer reached rather than the last
      // frame that happened to commit.
      commitPendingWidth();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  return {
    editingFile,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
    confirmLeave,
  };
};
