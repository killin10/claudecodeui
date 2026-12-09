import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

/** Isolates Pi's resource discovery from project and global extensions/MCP while retaining its configured model access. */
export async function preparePiAgent() {
  const source = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent');
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudcli-pi-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    // Pi locks the real path of auth.json for serialized native credential refresh.
    if (existsSync(path.join(source, 'auth.json'))) await symlink(path.join(source, 'auth.json'), path.join(directory, 'auth.json'));
    for (const file of ['models.json', 'models-store.json']) {
      if (existsSync(path.join(source, file))) await copyFile(path.join(source, file), path.join(directory, file));
    }
    const settings = path.join(source, 'settings.json');
    const { defaultProvider, defaultModel } = existsSync(settings) ? JSON.parse(await readFile(settings, 'utf8')) : {};
    const defaultArgs = defaultProvider && defaultModel ? ['--provider', defaultProvider, '--model', defaultModel] : [];
    return { directory, defaultArgs, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Keeps native lookup private to one app session and refuses Pi's create-if-missing resume behavior. */
export async function piSessionArgs(appId: string, nativeId: string | null) {
  const hash = createHash('sha256').update(appId).digest('hex');
  const directory = path.join(path.dirname(getDatabasePath()), 'pi-sessions', hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const args = ['--session-dir', directory];
  if (!nativeId) return args;
  const matches = (await readdir(directory)).filter(name => name.endsWith(`_${nativeId}.jsonl`));
  if (matches.length !== 1) throw new Error('The bound Pi session file is missing or ambiguous.');
  return [...args, '--session', path.join(directory, matches[0])];
}
