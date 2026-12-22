import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useEditorSidebar } from '@/modules/code-editor/hooks/useEditorSidebar';
import { api } from '@/shared/api';
import { createSessionLru, parseWorkspaceFile } from '@/shared/utils';

const workspacePanels = createSessionLru('test:files', parseWorkspaceFile);

const project = { projectId: 'p', fullPath: '/p', displayName: 'Project' };
const options = { workspacePanels, selectedProject: project, isMobile: false, panelKey: 'session:a' };
const tree = () => Response.json(['a', 'b'].map(name => ({ type: 'file', path: '/p/' + name, name })));
const mount = () => renderHook(useEditorSidebar, { initialProps: options });

beforeEach(() => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  vi.spyOn(api, 'getFiles').mockImplementation(async () => tree());
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of [options.panelKey, 'session:b', 'roz:1', 'project:p']) workspacePanels.delete(key);
});

it('isolates A, B, project drafts and Roz, including layout, line, unmounts and explicit close', async () => {
  const { result, rerender, unmount } = mount();
  act(() => {
    result.current.handleFileOpen('/p/a', null, 42);
    result.current.handleToggleEditorExpand();
  });
  rerender({ ...options, panelKey: 'session:b' });
  expect(result.current.editingFile).toBeNull();
  expect(result.current.editorExpanded).toBe(false);
  act(() => result.current.handleFileOpen('/p/b'));
  rerender({ ...options, panelKey: 'project:p' });
  expect(result.current.editingFile).toBeNull();
  act(() => result.current.handleFileOpen('/p/a'));
  rerender({ ...options, panelKey: 'roz:1' });
  act(() => result.current.handleFileOpen('/p/b', null, 8));
  unmount();
  const next = mount();
  await waitFor(() => expect(next.result.current.editingFile).toMatchObject({ path: '/p/a', line: 42, projectId: 'p' }));
  expect(next.result.current.editorExpanded).toBe(true);
  act(() => next.result.current.handleCloseEditor());
  expect(workspacePanels.get(options.panelKey)).toBeUndefined();
  next.rerender({ ...options, panelKey: 'session:b' });
  await waitFor(() => expect(next.result.current.editingFile?.path).toBe('/p/b'));
  next.rerender({ ...options, panelKey: 'roz:1' });
  await waitFor(() => expect(next.result.current.editingFile?.line).toBe(8));
  next.rerender({ ...options, panelKey: 'project:p' });
  await waitFor(() => expect(next.result.current.editingFile?.path).toBe('/p/a'));
});

it('discards missing targets without opening them or persisting diff snapshots', async () => {
  const { result, rerender } = mount();
  act(() => result.current.handleFileOpen('/p/b'));
  act(() => result.current.handleFileOpen('/p/a', { new_string: 'draft' }));
  expect(workspacePanels.get(options.panelKey)).toBeUndefined();
  act(() => result.current.handleFileOpen('/p/gone'));
  rerender({ ...options, panelKey: 'session:b' });
  rerender(options);
  await waitFor(() => expect(workspacePanels.get(options.panelKey)).toBeUndefined());
  expect(result.current.editingFile).toBeNull();
});

it('restores a non-default width and cross-project Roz output under its original read policy', async () => {
  const path = '/external/reports/output.ts';
  workspacePanels.set('roz:1', {
    kind: 'file', projectId: 'p', path, line: 9, editorWidth: 475, editorExpanded: false,
  });
  vi.spyOn(api, 'projects').mockImplementation(async () => Response.json([
    { projectId: 'other', fullPath: '/external' },
  ]));
  vi.mocked(api.getFiles).mockImplementationOnce(async () => Response.json([
    { type: 'directory', children: [{ type: 'file', path }] },
  ]));
  const { result } = renderHook(() => useEditorSidebar({ ...options, panelKey: 'roz:1' }));
  await waitFor(() => expect(result.current.editingFile).toMatchObject({ path, line: 9, projectId: 'p' }));
  expect(api.getFiles).toHaveBeenCalledWith('other', expect.anything());
  expect(result.current.editorWidth).toBe(475);
  expect(result.current.hasManualWidth).toBe(true);
  act(() => result.current.editingFile?.onRestoreFailure?.(404));
  expect(result.current.editingFile).toBeNull();
  expect(workspacePanels.get('roz:1')).toBeUndefined();
});

it('ignores late file picks from another session and cancels pending automatic loads on switch', async () => {
  const { result, rerender } = mount();
  const pickA = result.current.handleFileOpen;
  act(() => pickA('/p/a'));
  rerender({ ...options, panelKey: 'session:b' });
  expect(pickA('/p/b')).toBe(false);
  let finish!: (res: Response) => void;
  vi.mocked(api.getFiles).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  rerender(options);
  rerender({ ...options, panelKey: 'session:b' });
  await act(async () => { finish(tree()); });
  expect(result.current.editingFile).toBeNull();
  expect(workspacePanels.get('session:b')).toBeUndefined();
});

it('does not let a late validation replace an explicit open', async () => {
  const { result, unmount } = mount();
  act(() => result.current.handleFileOpen('/p/a'));
  unmount();
  let finish!: (res: Response) => void;
  vi.mocked(api.getFiles).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const next = mount();
  act(() => next.result.current.handleFileOpen('/p/b'));
  await act(async () => { finish(tree()); });
  expect(next.result.current.editingFile?.path).toBe('/p/b');
});

it('retains a valid file after a navigation-aborted read; resizing a mobile visit does not initiate another load', async () => {
  const first = mount();
  act(() => first.result.current.handleFileOpen('/p/a'));
  first.unmount();
  const next = mount();
  await waitFor(() => expect(next.result.current.editingFile?.path).toBe('/p/a'));
  act(() => next.result.current.editingFile?.onRestoreFailure?.());
  expect(next.result.current.editingFile).toBeNull();
  expect(workspacePanels.get(options.panelKey)).toMatchObject({ path: '/p/a' });
  next.unmount();
  const mobile = renderHook(useEditorSidebar, { initialProps: { ...options, isMobile: true } });
  mobile.rerender(options);
  expect(api.getFiles).toHaveBeenCalledTimes(1);
});

it.each([true, false])('never auto-opens on narrow screens (isMobile=%s), but accepts manual opens', isMobile => {
  const { result, unmount } = mount();
  act(() => result.current.handleFileOpen('/p/a'));
  unmount();
  vi.mocked(window.matchMedia).mockReturnValue({ matches: isMobile } as MediaQueryList);
  const next = renderHook(() => useEditorSidebar({ ...options, isMobile }));
  expect(api.getFiles).not.toHaveBeenCalled();
  expect(next.result.current.editingFile).toBeNull();
  act(() => next.result.current.handleFileOpen('/p/b'));
  expect(next.result.current.editingFile?.path).toBe('/p/b');
});
