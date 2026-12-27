import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PaletteOpsProvider, usePaletteOpsRegister } from '@/modules/command-palette';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { useWorkspaceEditor } from '@/modules/project-workspace/hooks/useWorkspaceEditor';
import { RozPage, useRozWorkspace, workspaceFiles as workspacePanels } from '@/modules/roz';
import { api } from '@/shared/api';

const alpha = { projectId: 'alpha', fullPath: '/alpha', displayName: 'Alpha' };
const beta = { projectId: 'beta', fullPath: '/beta', displayName: 'Beta' };
const saved = { kind: 'file', path: '/beta/old.ts', projectId: 'beta', line: 9, editorWidth: 480, editorExpanded: false } as const;
const tree = () => Response.json(['old.ts', 'new.ts'].map(name => ({ type: 'file', name, path: '/beta/' + name })));

beforeEach(() => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
  vi.spyOn(api, 'getFiles').mockImplementation(async () => tree());
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ['session:a', 'session:b', 'roz:']) workspacePanels.delete(key);
});

it('waits for the owning project on a sidebar session pick before restoring its file', async () => {
  workspacePanels.set('session:b', saved);
  const { result, rerender } = renderHook(({ project, id, owner }) => useWorkspaceEditor({
    selectedProject: project, selectedSession: { id, __projectId: owner }, routeSessionId: id,
    isMobile: false, isVisible: true, roz: null,
  }), { initialProps: { project: alpha, id: 'a', owner: 'alpha' } });
  act(() => result.current.handleFileOpen('/alpha/a.ts'));

  // A project-tree pick updates the route and session before project reconciliation.
  rerender({ project: alpha, id: 'b', owner: 'beta' });
  expect(result.current.editingFile).toBeNull();
  expect(workspacePanels.get('session:b')).toEqual(saved);
  expect(api.getFiles).not.toHaveBeenCalled();

  rerender({ project: beta, id: 'b', owner: 'beta' });
  await waitFor(() => expect(result.current.editingFile).toMatchObject({ path: saved.path, line: 9 }));
  expect(api.getFiles).toHaveBeenCalledWith('beta', expect.anything());
  expect(workspacePanels.get('session:a')).toMatchObject({ path: '/alpha/a.ts' });
});

it('preserves a live draft and its cache when a replacement is declined', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result, rerender } = renderHook(({ explicitOpen }) => useWorkspaceEditor({
    selectedProject: beta, selectedSession: null, isMobile: false, isVisible: true,
    roz: { toolbar: null, unread: false, selected: null, panelKey: 'roz:', explicitOpen, close: vi.fn() },
  }), { initialProps: { explicitOpen: false } });
  act(() => {
    result.current.handleFileOpen(saved.path);
    result.current.handleUnsavedChangesChange(true);
  });
  rerender({ explicitOpen: true });
  expect(result.current.handleFileOpen('/beta/new.ts')).toBe(false);
  rerender({ explicitOpen: false });
  expect(confirm).toHaveBeenCalledOnce();
  expect(result.current.editingFile?.path).toBe(saved.path);
  expect(workspacePanels.get('roz:')).toMatchObject({ path: saved.path });
  expect(api.getFiles).not.toHaveBeenCalled();
});

function EmbeddedEditor() {
  const location = useLocation();
  const roz = useRozWorkspace();
  const editor = useWorkspaceEditor({
    selectedProject: beta, selectedSession: null, isMobile: false, isVisible: true, roz,
  });
  const resolve = useFileOpenResolver(beta, editor.handleFileOpen);
  usePaletteOpsRegister({ openFileInEditor: path => resolve(path) });
  return <>
    <button onClick={() => { if (editor.handleFileOpen('/beta/new.ts')) roz?.close(); }}>Open file</button>
    <output>{location.state ? 'requested' : 'consumed'}:{editor.editingFile?.path}</output>
  </>;
}

it('gives explicit observation priority over a saved file and restores only the last accepted panel', async () => {
  workspacePanels.set('roz:', saved);
  const task = { id: 'one', title: 'Build', status: 'running', provider: 'pi', latestSessionId: 'exec' };
  vi.spyOn(api.roz, 'tasks').mockImplementation(async () => Response.json([task]));
  vi.spyOn(api.roz, 'settings').mockImplementation(async () => Response.json({}));
  // Hold the transcript request so only the workspace and panel lifecycles participate.
  vi.spyOn(api.roz, 'taskSession').mockImplementation(() => new Promise(() => {}));
  const mount = (state?: { rozObserveSessionId: string }) => render(
    <MemoryRouter initialEntries={[{ pathname: '/roz', state }]}>
      <PaletteOpsProvider><RozPage><EmbeddedEditor /></RozPage></PaletteOpsProvider>
    </MemoryRouter>,
  );
  const first = mount({ rozObserveSessionId: 'exec' });
  await first.findByRole('complementary', { name: 'Roz task' });
  expect(api.getFiles).not.toHaveBeenCalled();
  fireEvent.click(first.getByText('Open file'));
  await first.findByText('consumed:/beta/new.ts');
  expect(first.queryByRole('complementary', { name: 'Roz task' })).toBeNull();
  first.unmount();

  const second = mount();
  await second.findByText('consumed:/beta/new.ts');
  fireEvent.click(await second.findByRole('button', { name: '1 active' }));
  fireEvent.click(second.getByRole('button', { name: 'View on right', description: 'Build' }));
  await second.findByRole('complementary', { name: 'Roz task' });
  expect(second.getByText('consumed:')).toBeTruthy();
  second.unmount();

  const third = mount();
  await third.findByRole('complementary', { name: 'Roz task' });
  expect(third.getByText('consumed:')).toBeTruthy();
  expect(api.getFiles).toHaveBeenCalledTimes(1);
});

it('does not restore an old Roz file after consuming a slow relative rozOutputPath', async () => {
  workspacePanels.set('roz:', saved);
  vi.spyOn(api.roz, 'tasks').mockImplementation(async () => Response.json([]));
  vi.spyOn(api.roz, 'settings').mockImplementation(async () => Response.json({}));
  let finish!: (value: Response) => void;
  vi.mocked(api.getFiles).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<MemoryRouter initialEntries={[{ pathname: '/roz', state: { rozOutputPath: 'new.ts' } }]}>
    <PaletteOpsProvider><RozPage><EmbeddedEditor /></RozPage></PaletteOpsProvider>
  </MemoryRouter>);
  await view.findByText('consumed:');
  expect(api.getFiles).toHaveBeenCalledTimes(1);
  expect(workspacePanels.get('roz:')).toBeUndefined();
  await act(async () => { finish(tree()); });
  await view.findByText('consumed:/beta/new.ts');
  expect(workspacePanels.get('roz:')).toMatchObject({ path: '/beta/new.ts', projectId: 'beta' });
});
