import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Standalone protocol peer, deliberately independent of the SDK/client under test.
const mode = process.argv[2];
const sessionId = 'native-fixture-id';
let promptId: number;
const modelOption = {
  id: 'model', name: 'Model', type: 'select', currentValue: 'fixture-default',
  options: [{ value: 'fixture-default', name: 'Default' }, { value: 'model-high', name: 'Model (High)' }],
};
const tierOption = {
  ...modelOption, currentValue: 'gemini-4-neon-low',
  options: [{ group: 'gemini', name: 'Gemini', options: [
    { value: 'gemini-4-neon-low', name: 'Neon (Low)' },
    { value: 'gemini-4-neon-high', name: 'Neon (High)' },
  ] }],
};
let prompts = 0;
if (mode === 'warm-tree') {
  // Stand in for a nested MCP server that does not close on SIGTERM.
  spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync('descendant', String(process.pid));
    setTimeout(() => process.exit(), 15000);
  `], { stdio: 'ignore' });
}
appendFileSync('pids', process.pid + '\n');
const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const update = (value: object) => send({ method: 'session/update', params: { sessionId, update: value } });
const chunk = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const finish = (stopReason: string) => send({ id: promptId, result: { stopReason } });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, result, params } = JSON.parse(line);
  if (method) appendFileSync('requests', `${method}\n`);
  if (['session/new', 'session/resume', 'session/load'].includes(method)) {
    const [server] = params.mcpServers;
    if (mode.startsWith('assistant-')) {
      if (server?.headers[0]?.value !== 'Bearer fixture-turn') throw new Error('Missing current credential');
    } else if (server) throw new Error('Ordinary chat received an MCP server');
  }
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true },
        mcpCapabilities: { http: mode !== 'assistant-no-http' }, sessionCapabilities: mode === 'assistant-resume' ? { resume: {} } : mode === 'fork' ? { fork: {} } : {},
        loadSession: mode.startsWith('warm') || mode === 'load' || mode === 'assistant-load' || mode.startsWith('load-effort') } } });
      break;
    case 'session/fork':
      send({ id, result: { sessionId, configOptions: [modelOption] } });
      break;
    case 'session/new':
      send({ id, result: { sessionId, configOptions: [
        mode === 'warm-empty' ? { ...modelOption, options: [] } : mode === 'warm-tiers' ? tierOption : modelOption,
      ] } });
      break;
    case 'session/resume':
    case 'session/load':
      if (params.sessionId !== sessionId) throw new Error('Incorrect resume id');
      chunk('old history');
      if (mode === 'load-effort') {
        send({
          id,
          result: {
            configOptions: [
              modelOption,
              {
                id: 'thought_level',
                name: 'Thought level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        });
      } else if (mode === 'load-effort-binary') {
        send({
          id,
          result: {
            configOptions: [
              { id: 'model', name: 'Model', type: 'select', currentValue: 'neon-low', options: [{ value: 'neon-low', name: 'Neon (Low)' }] },
              {
                id: 'thought_level',
                name: 'Thought level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        });
      } else {
        send({ id, result: mode === 'warm-missing' ? {} : { configOptions: [mode === 'warm-empty' ? tierOption : modelOption] } });
      }
      break;
    case 'session/set_config_option':
      appendFileSync('config-updates', `${params.configId}=${params.value}\n`);
      send({
        id,
        result: {
          configOptions: [
            mode === 'warm-drop-catalog' ? { ...modelOption, options: [] } : modelOption,
            {
              id: params.configId,
              name: 'Thought level',
              type: 'select',
              currentValue: params.value,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
      break;
    case 'session/set_model':
      if (!['model-high', 'neon-low', 'gemini-4-neon-high'].includes(params.modelId)) throw new Error('Incorrect model');
      appendFileSync('model-updates', params.modelId + '\n');
      send({ id, result: {} });
      break;
    case 'session/set_mode':
      if (mode === 'warm-disconnect' && prompts) process.exit(9);
      if (!['accept-edits', 'default'].includes(params.modeId)) throw new Error('Incorrect mode');
      send({ id, result: {} });
      break;
    case 'session/prompt':
      if (mode.startsWith('assistant-')) {
        const text = params.prompt.map((block: { text: string }) => block.text).join('\n');
        if (!text.includes('role instructions') || !text.includes('fresh context') || text.includes('fixture-turn')) {
          throw new Error('Incorrect assistant prompt');
        }
      }
      if (mode === 'attachments') {
        const [text, image] = params.prompt;
        if (!text.text.includes('/note.txt') || image.type !== 'image' || image.mimeType !== 'image/png'
          || Buffer.from(image.data, 'base64').toString() !== 'image fixture') throw new Error('Invalid attachment blocks');
      }
      promptId = id;
      prompts++;
      if (mode === 'warm-error' && prompts > 1) {
        chunk('not replayable');
        process.exitCode = 9;
        process.stdout.end(() => process.exit(9));
        break;
      }
      update({
        sessionUpdate: 'usage_update',
        used: 321,
        size: 2048,
        ...(mode === 'usage-cost' ? { cost: { amount: 0.42, currency: 'USD' } } : {}),
      });
      if (mode.startsWith('command-')) {
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell', title: 'run_command', status: 'in_progress' });
        if (mode === 'command-background') {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed',
            rawOutput: 'Tool is running as a background task: task-1234' });
        }
        if (mode === 'command-end') finish('end_turn');
        if (mode === 'command-error') finish('refusal');
        break;
      }
      if (mode.startsWith('warm-timing')) {
        chunk(' ');
        send({ method: 'session/update', params: { sessionId: 'child',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'other' } } } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'progress', status: 'in_progress' });
        if (mode === 'warm-timing') {
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
          chunk('later');
        }
        finish('end_turn');
        break;
      }
      chunk('Hello');
      chunk(' world');
      update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit note', kind: 'edit', status: 'pending' });
      if (process.argv.includes('--dangerously-skip-permissions')) {
        if (!process.argv.includes('--sandbox')) throw new Error('Missing terminal sandbox');
        finish('end_turn');
        break;
      }
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
        toolCall: { toolCallId: 'edit', title: 'Edit note', kind: 'edit', rawInput: { path: 'secret' } },
        options: [
          { optionId: 'persistent', kind: 'allow_always', name: 'Always' },
          { optionId: 'yes', kind: 'allow_once', name: 'Once' },
          { optionId: 'no', kind: 'reject_once', name: 'Deny' },
        ],
      } });
      if (mode === 'exit') process.exit(9);
      break;
    case 'session/cancel':
      finish('cancelled');
      break;
    default:
      if (id === 'stray') writeFileSync('stray', result.outcome.outcome);
      if (id !== 'permission' || result?.outcome.outcome !== 'selected') break;
      const allowed = result.outcome.optionId === 'yes';
      if (allowed) writeFileSync('note', 'hello');
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: allowed ? 'completed' : 'failed',
        content: allowed ? [{ type: 'diff', path: 'note', oldText: '', newText: 'hello' }] : [],
        rawOutput: allowed ? 'written' : 'denied' });
      if (mode === 'denied') chunk('  ');
      if (mode === 'recovered') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'alternative', title: 'Read', kind: 'read', status: 'completed' });
        chunk('Recovered');
      }
      finish('end_turn');
      if (mode === 'warm-idle') setTimeout(() => {
        chunk('late text');
        send({ id: 'stray', method: 'session/request_permission', params: { sessionId,
          toolCall: { toolCallId: 'late', title: 'late approval' }, options: [] } });
      }, 20);
      if (mode === 'warm-exit') setTimeout(() => process.exit(8), 10);
  }
}
