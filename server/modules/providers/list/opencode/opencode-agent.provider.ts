import type { OpenCodeClient, SessionInfo, ModelRef } from '@opencode/client';

import { sessionExtensionsDb, sessionsDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { withOpenCodeDb } from './opencode-db.provider.js';

function readOpenCodeAgent(sessionID: string): string | null {
  return withOpenCodeDb((db) => {
    const row = db.prepare('SELECT agent FROM session_v2 WHERE id = ?').get(sessionID) as { agent: string | null } | undefined;
    return row?.agent ?? null;
  }) ?? null;
}

/** Used by `opencode-settings-permissions.service.ts` to read an app session's current OpenCode agent. */
export function readOpenCodeSessionAgent(sessionId: string): { agent: string | null } {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.provider !== 'opencode') {
    throw new AppError('OpenCode session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  const nativeId = session.provider_session_id;
  return { agent: nativeId?.startsWith('ses_') ? readOpenCodeAgent(nativeId) : null };
}

async function defaultAgent(client: OpenCodeClient, directory: string, signal: AbortSignal): Promise<string> {
  const entries = await client.config.get({ location: { directory } }, { signal });
  let agent = 'build';
  for (const entry of entries) {
    if (entry.type === 'document' && entry.info.default_agent) agent = entry.info.default_agent;
  }
  return agent;
}

const nonPlanDefault = (configured: string): string => configured === 'plan' ? 'build' : configured;

function initialAgent(mode: unknown, explicit: boolean, configured: string): string {
  if (mode === 'plan') return 'plan';
  return explicit ? nonPlanDefault(configured) : configured;
}

function resumedAgent(
  existing: SessionInfo,
  mode: unknown,
  explicit: boolean,
  configured: string,
  savedPreviousAgent: string | null,
): string {
  if (!explicit) return existing.agent ?? configured;
  if (mode === 'plan') return 'plan';
  if (existing.agent !== 'plan') return existing.agent ?? configured;
  const previous = savedPreviousAgent
    ?? (typeof existing.metadata?.cloudcliPreviousAgent === 'string' ? existing.metadata.cloudcliPreviousAgent : null);
  if (previous && previous !== 'plan') return previous;
  return nonPlanDefault(configured);
}

async function switchAgent(
  client: OpenCodeClient,
  existing: SessionInfo,
  agent: string,
  previousAgent: string,
  explicit: boolean,
  appSessionId: string | null,
  signal: AbortSignal,
): Promise<void> {
  if (agent !== existing.agent) {
    if (agent === 'plan') {
      sessionExtensionsDb.setPreviousAgent(existing.id, previousAgent, {
        provider: 'opencode',
        appSessionId,
      });
    }
    await client.session.switchAgent({ sessionID: existing.id, agent }, { signal });
  }
  // Keep recovery metadata until the native switch succeeds.
  if (explicit && agent !== 'plan') {
    sessionExtensionsDb.setPreviousAgent(existing.id, null, {
      provider: 'opencode',
      appSessionId,
    });
  }
}

/** Runtime session setup keeps ordinary resume separate from an explicit permission-mode change. */
export async function prepareOpenCodeSession(client: OpenCodeClient, input: {
  sessionID: string | null;
  appSessionId: string | null;
  directory: string;
  permissionMode: unknown;
  permissionModeExplicit: boolean;
  assistantSession?: boolean;
  model?: ModelRef;
}, signal: AbortSignal): Promise<SessionInfo> {
  const configured = await defaultAgent(client, input.directory, signal);
  if (!input.sessionID) {
    const created = await client.session.create({
      location: { directory: input.directory },
      agent: initialAgent(input.permissionMode, input.permissionModeExplicit, configured),
      model: input.model,
      metadata: input.appSessionId ? { cloudcliSessionId: input.appSessionId } : {},
    }, { signal });
    if (input.permissionMode === 'plan') {
      sessionExtensionsDb.setPreviousAgent(created.id, nonPlanDefault(configured), {
        provider: 'opencode',
        appSessionId: input.appSessionId,
      });
    }
    return created;
  }
  const existing = await client.session.get({ sessionID: input.sessionID }, { signal });
  const savedPreviousAgent = sessionExtensionsDb.getPreviousAgent(existing.id, {
    provider: 'opencode',
    appSessionId: input.appSessionId,
  });
  // Earlier assistant sessions used a private agent. Resume them under the user's native agent.
  const nativeAgent = (name: string) => input.assistantSession && name === 'cloudcli-assistant'
    ? nonPlanDefault(configured) : name;
  const agent = nativeAgent(
    resumedAgent(existing, input.permissionMode, input.permissionModeExplicit, configured, savedPreviousAgent),
  );
  await switchAgent(
    client,
    existing,
    agent,
    nativeAgent(existing.agent ?? configured),
    input.permissionModeExplicit,
    input.appSessionId,
    signal,
  );
  if (input.model) {
    const sameModel = input.model.providerID === existing.model?.providerID && input.model.id === existing.model.id;
    const model = sameModel && input.model.variant === undefined && existing.model?.variant
      ? { ...input.model, variant: existing.model.variant } : input.model;
    await client.session.switchModel({ sessionID: existing.id, model }, { signal });
  }
  return existing;
}
