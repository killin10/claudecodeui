import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

const STATIC_REPORT_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const session = process.argv[2];
  const rawTool = process.argv[3];
  if (!session || !/^[\\w-]+$/.test(session) || !rawTool) {
    throw new Error('Usage: report.cjs <session> <tool>');
  }
  const tokenPath = path.join(__dirname, session + '.token');
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  const port = process.env.SERVER_PORT || '3001';
  const endpoint = 'http://127.0.0.1:' + port + '/api/personal-agent-mcp';
  const params = { name: rawTool.replace(/^assistant_/, ''), arguments: JSON.parse(fs.readFileSync(0, 'utf8')) };
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
  });
  if (!response.ok) throw new Error('Report failed: ' + response.status);
  const { result } = await response.json();
  console.log(result.content[0].text);
  if (result.isError) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`;

function reportClientsDir() {
  return path.join(path.dirname(getDatabasePath()), 'assistant-report-clients');
}

async function atomicWritePrivate(file: string, content: string, mode = 0o600) {
  const temporary = `${file}.${randomUUID()}`;
  await writeFile(temporary, content, { mode });
  await rename(temporary, file);
}

/**
 * Detached task turns can run outside the original MCP host. Installs one static
 * helper script and stores the session's bearer token in a separate 0600 `.token`
 * file so secrets are never embedded in generated JavaScript or CLI arguments.
 */
export async function backgroundReportInstructions(session: string, token: string) {
  if (!/^[\w-]+$/.test(session) || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Invalid reporting binding');
  }
  const directory = reportClientsDir();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const scriptPath = path.join(directory, 'report.cjs');
  const tokenPath = path.join(directory, `${session}.token`);
  await Promise.all([
    atomicWritePrivate(scriptPath, STATIC_REPORT_SCRIPT, 0o700),
    atomicWritePrivate(tokenPath, token, 0o600),
    // Remove any legacy per-session generated client script from older releases.
    rm(path.join(directory, `${session}.cjs`), { force: true }),
  ]);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = `${quote(process.execPath)} ${quote(scriptPath)} ${quote(session)}`;
  return `For autonomous background turns, use this session's local reporting tool through the shell: ${command} TOOL_NAME, where TOOL_NAME is notify_user, ask_user or deliver_result, with the JSON arguments on stdin (a quoted heredoc works). Include this exact command and the required arguments in scheduled prompts. It calls the same CloudCLI tools and returns the delivery receipt. Keep the client private.`;
}

/** Removes the private reporting token (and any legacy script) once a task is deleted. */
export async function cleanupReportClient(session: string) {
  if (!/^[\w-]+$/.test(session)) return;
  const directory = reportClientsDir();
  await Promise.all([
    rm(path.join(directory, `${session}.token`), { force: true }),
    rm(path.join(directory, `${session}.cjs`), { force: true }),
  ]);
}
