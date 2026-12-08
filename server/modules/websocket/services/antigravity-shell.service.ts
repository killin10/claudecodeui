import pty, { type IPty } from 'node-pty';
import { WebSocket } from 'ws';

import { openAntigravityTerminal } from '@/modules/providers/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';

type AntigravityTerminalOptions = {
  ws: WebSocket;
  sessionId: string | null;
  hasSession: boolean;
  projectPath: string;
  owner?: string | number;
  ptySessionKey: string | null;
  cols: number;
  rows: number;
  spawnPty?: typeof pty.spawn;
  onExit: () => void;
};

/**
 * Opens a native Antigravity CLI terminal PTY bound to an existing chat session,
 * forwards output frames over the shell websocket, and syncs newly produced
 * terminal history back into the session store on exit.
 * Consumed by `shell-websocket.service.ts`.
 */
export async function startAntigravityTerminal(options: AntigravityTerminalOptions): Promise<IPty | null> {
  const { ws, sessionId, hasSession, projectPath, owner, ptySessionKey, cols, rows, spawnPty, onExit } = options;
  if (ptySessionKey || !hasSession || !sessionId || !owner) {
    throw new Error('Start an Antigravity chat before opening its terminal.');
  }
  const handoff = await openAntigravityTerminal(sessionId, projectPath, owner);
  if (ws.readyState !== WebSocket.OPEN) {
    const imported = await handoff.finish();
    if (imported) await broadcastSessionUpserted(sessionId);
    return null;
  }
  let shellProcess: IPty;
  try {
    shellProcess = (spawnPty ?? pty.spawn)(handoff.executable, handoff.args, {
      cwd: projectPath,
      name: 'xterm-256color',
      cols,
      rows,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
  } catch (error) {
    const imported = await handoff.finish();
    if (imported) await broadcastSessionUpserted(sessionId);
    throw error;
  }
  shellProcess.onData((chunk) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'output', data: chunk }));
  });
  shellProcess.onExit(() => {
    onExit();
    void handoff.finish()
      .then((imported) => (imported ? broadcastSessionUpserted(sessionId) : undefined))
      .catch((error) => console.error('[Antigravity] Terminal history sync failed:', error))
      .finally(() => ws.close());
  });
  return shellProcess;
}
