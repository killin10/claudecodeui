import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';

/** Detached task turns can run outside the original MCP host. Give the bound session a local client for the same tools. */
export async function backgroundReportInstructions(session: string, token: string) {
  if (!/^[\w-]+$/.test(session) || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid reporting binding');
  const directory = path.join(path.dirname(getDatabasePath()), 'assistant-report-clients');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, session + '.cjs');
  const temporary = file + '.' + randomUUID();
  const endpoint = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  const client = `const fs = require('node:fs');
async function main() {
  const params = { name: process.argv[2].replace(/^assistant_/, ''), arguments: JSON.parse(fs.readFileSync(0, 'utf8')) };
  const response = await fetch(${JSON.stringify(endpoint)}, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ${token}', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
  });
  if (!response.ok) throw new Error('Report failed: ' + response.status);
  const { result } = await response.json();
  console.log(result.content[0].text);
  if (result.isError) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
  await writeFile(temporary, client, { mode: 0o600 });
  await rename(temporary, file);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = quote(process.execPath) + ' ' + quote(file);
  return `For autonomous background turns, use this session's local reporting tool through the shell: ${command} TOOL_NAME, where TOOL_NAME is notify_user, ask_user or deliver_result, with the JSON arguments on stdin (a quoted heredoc works). Include this exact command and the required arguments in scheduled prompts. It calls the same CloudCLI tools and returns the delivery receipt. Keep the client private.`;
}
