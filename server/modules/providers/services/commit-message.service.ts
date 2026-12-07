import { execFile } from 'node:child_process';

import { generateAntigravityDraft } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { parseOpenCodeModel } from '@/modules/providers/list/opencode/opencode-config.js';
import { startOpenCodeServer } from '@/modules/providers/list/opencode/opencode-server.provider.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';

/** Used by Git to generate a draft without adding a turn to the user's conversation. */
export async function generateProviderCommitMessage(
  provider: 'codex' | 'opencode' | 'antigravity',
  prompt: string,
  cwd: string,
  sessionId?: string,
  defaultModel?: string,
): Promise<string> {
  const requestedModel = sessionId ? defaultModel : providerModelsService.resolveProjectSelection(provider, cwd).model ?? defaultModel;
  const { model, effort } = await providerModelsService.resolveSessionModel(provider, { sessionId, requestedModel });
  if (!model) throw new Error('No model selected for commit message generation.');
  if (provider === 'antigravity') return generateAntigravityDraft(model, prompt, effort);
  if (provider === 'opencode') {
    const reference = parseOpenCodeModel(model);
    const signal = AbortSignal.timeout(120_000);
    const { client, server } = await startOpenCodeServer(signal, cwd);
    try {
      // Project-configured models are resolved by the session API. Use an empty
      // temporary session so a draft never reads or appends to the chat history.
      const session = await client.session.create({
        model: reference,
        location: { directory: cwd },
        metadata: { cloudcliCommitDraft: true },
      }, { signal });
      try {
        const reply = await client.session.generate({ sessionID: session.id, prompt }, { signal });
        // OpenCode sometimes wraps plain-text drafts in its SEARCH/REPLACE edit protocol.
        return reply.text
          .replace(/<{7} SEARCH[\s\S]*?^={7}[ \t]*$([\s\S]*?)>{7} REPLACE/gm, '$1')
          .replace(/<{7} SEARCH([\s\S]*?)>{7} REPLACE/g, '$1');
      } finally {
        await client.session.remove({ sessionID: session.id }, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      }
    } finally {
      server.close();
    }
  }

  const cli = resolveCodexCli();
  if (!cli) throw new Error('Codex CLI is unavailable.');
  return new Promise((resolve, reject) => {
    const args = [...cli.commandArgs, 'exec', '--ephemeral', '--sandbox', 'read-only', '--model', model, '-'];
    const child = execFile(cli.command, args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.split(/\r?\n/).reverse().find(line => /^(?:ERROR:|error:|Not inside a trusted directory)/i.test(line));
        reject(new Error(detail?.slice(0, 600) || `Codex generation failed (${error.signal ?? error.code}).`));
        return;
      }
      resolve(stdout.trim());
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(prompt);
  });
}
