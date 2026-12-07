import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Standalone protocol peer, deliberately independent of the SDK/client under test.
const mode = process.argv[2];
const sessionId = 'native-fixture-id';
let promptId;
const send = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const update = value => send({ method: 'session/update', params: { sessionId, update: value } });
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const finish = stopReason => send({ id: promptId, result: { stopReason } });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, result, params } = JSON.parse(line);
  if (method) appendFileSync('requests', `${method}\n`);
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, loadSession: mode === 'load' } } });
      break;
    case 'session/new':
      send({ id, result: { sessionId, configOptions: [{ id: 'model', name: 'Model', type: 'select',
        currentValue: 'fixture-default', options: [{ value: 'fixture-default', name: 'Default' }] }] } });
      break;
    case 'session/load':
      if (params.sessionId !== sessionId) throw new Error('Incorrect resume id');
      chunk('old history');
      send({ id, result: {} });
      break;
    case 'session/set_model':
      if (params.modelId !== 'model-high') throw new Error('Incorrect model');
      send({ id, result: {} });
      break;
    case 'session/set_mode':
      if (!['accept-edits', 'default'].includes(params.modeId)) throw new Error('Incorrect mode');
      send({ id, result: {} });
      break;
    case 'session/prompt':
      if (mode === 'attachments') {
        const [text, image] = params.prompt;
        if (!text.text.includes('/note.txt') || image.type !== 'image' || image.mimeType !== 'image/png'
          || Buffer.from(image.data, 'base64').toString() !== 'image fixture') throw new Error('Invalid attachment blocks');
      }
      promptId = id;
      update({ sessionUpdate: 'usage_update', used: 321, size: 2048 });
      chunk('Hello');
      chunk(' world');
      update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit note', kind: 'edit', status: 'pending' });
      if (process.argv.includes('--dangerously-skip-permissions')) {
        if (!process.argv.includes('--sandbox')) throw new Error('Missing terminal sandbox');
        finish('end_turn');
        break;
      }
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
        toolCall: { toolCallId: 'edit', title: 'Edit note' },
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
      if (id !== 'permission' || result?.outcome.outcome !== 'selected') break;
      const allowed = result.outcome.optionId === 'yes';
      if (allowed) writeFileSync('note', 'hello');
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: allowed ? 'completed' : 'failed',
        content: allowed ? [{ type: 'diff', path: 'note', oldText: '', newText: 'hello' }] : [],
        rawOutput: allowed ? 'written' : 'denied' });
      finish('end_turn');
  }
}
