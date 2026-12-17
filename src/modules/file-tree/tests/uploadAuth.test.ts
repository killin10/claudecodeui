import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useFileTreeUpload } from '@/modules/file-tree/hooks/useFileTreeUpload';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

test.each([200, 429, 502, 401])('upload with X-Auth-Error only expires the session on 401 (status %s)', async (status) => {
  localStorage.setItem('auth-token', 'live');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('XMLHttpRequest', class {
    status = status;
    upload = {};
    onload?: () => void;
    open() {}
    setRequestHeader() {}
    getResponseHeader(name: string) { return name === 'X-Auth-Error' ? 'invalid' : null; }
    send() { this.onload?.(); }
  });
  const { result } = renderHook(() => useFileTreeUpload({
    selectedProject: { projectId: '1', displayName: 'files', fullPath: '/files' },
    onRefresh: vi.fn(),
    showToast: vi.fn(),
  }));
  await act(() => result.current.uploadFiles([new File(['data'], 'note.txt')]));
  expect(localStorage.getItem('auth-token')).toBe(status === 401 ? null : 'live');
  expect(result.current.uploadProgress?.status).toBe(status === 200 ? 'complete' : 'error');
});
