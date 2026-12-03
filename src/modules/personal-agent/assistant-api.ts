import { authenticatedFetch } from '@/shared/api';

/** Workspace components use the normal login session for all assistant reads and writes. */
export async function assistantApi<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const response = await authenticatedFetch(
    '/api/personal-agent' + path,
    body ? { method: 'POST', body: JSON.stringify(body) } : {},
  );
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.error?.message ?? result.message ?? String(response.status)), {
      status: response.status,
    });
  return result;
}
