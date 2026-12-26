import type { CliCommandDefinition, CliCommandFamily } from '@/shared/index.js';

import { kebabToCamelCase, MESSAGE_SOURCE_OPTIONS } from './cli-command-framework.js';

const SESSION_COMMANDS: Record<string, CliCommandDefinition> = {
  list: { options: ['provider', 'project-path', 'search', 'archive-state', 'execution-state', 'max-items', 'starting-token'], description: 'List sessions (automatically follows pagination unless max-items is set).' },
  show: { options: ['session-id'], required: ['session-id'], description: 'Show one CloudCLI session.' },
  create: { options: ['provider', 'project-path', 'model', 'effort', 'title', 'permission-mode', 'client-token', 'no-digest'], required: ['provider', 'project-path'], description: 'Create an empty session without starting a model.' },
  send: { options: ['session-id', ...MESSAGE_SOURCE_OPTIONS, 'effort', 'if-busy', 'client-token'], required: ['session-id'], description: 'Accept a durable message submission; return without waiting for execution.' },
  archive: { options: ['session-id'], required: ['session-id'], description: 'Archive an idle session without deleting its native data.' },
  restore: { options: ['session-id'], required: ['session-id'], description: 'Restore an archived session.' },
  delete: { options: ['session-id', 'permanent'], required: ['session-id', 'permanent'], description: 'Permanently delete the app session and native provider data.' },
  'message list': { options: ['session-id', 'max-items', 'starting-token'], required: ['session-id'], description: 'Read session history.' },
  'submission show': { options: ['session-id', 'submission-id'], required: ['session-id', 'submission-id'], description: 'Read a submission state and result, including a failed result.' },
  'submission wait': { options: ['session-id', 'submission-id', 'timeout-seconds'], required: ['session-id', 'submission-id'], description: 'Wait for a submission; exit nonzero unless it succeeds.' },
  'submission cancel': { options: ['session-id', 'submission-id'], required: ['session-id', 'submission-id'], description: 'Cancel this queued submission or stop its own active run.' },
};

// Consumed by automation-cli.ts to register the `cloudcli session` command family.
export const SESSION_COMMAND_FAMILY: CliCommandFamily = {
  name: 'session',
  apiPath: '/api/session-control/v1',
  commands: SESSION_COMMANDS,
  booleans: ['stdin', 'permanent', 'no-digest'],
  listQueryKeys: ['provider', 'project-path', 'search', 'archive-state', 'execution-state', 'starting-token'],
  helpLines: [
    'Permission modes: default, auto, accept-edits, bypass-permissions, plan (provider-specific).',
    'Use CloudCLI session IDs, not provider-native IDs. Project paths refer to the server; message files are local.',
    'create: --no-digest excludes the new session from summaries.',
    'create: --effort sets the session reasoning level. send: --effort overrides it for one submission.',
    'send: --if-busy queue|reject (default queue). --client-token deduplicates create/send requests.',
    'wait: --timeout-seconds defaults to 1800; timeout or Ctrl-C never cancels the server job.',
  ],
  validate(command, options, fail) {
    if (command === 'send' && MESSAGE_SOURCE_OPTIONS.filter((key) => options[key] !== undefined).length !== 1) {
      fail('INVALID_ARGUMENT', 'Specify exactly one of --message, --message-file or --stdin.');
    }
  },
  async execute(command, options, context) {
    const session = '/sessions/' + encodeURIComponent(String(options['session-id']));
    const submission = session + '/submissions/' + encodeURIComponent(String(options['submission-id']));
    switch (command) {
      case 'list': return context.list('/sessions', options);
      case 'show': return context.request('GET', session);
      case 'create': return context.request(
        'POST',
        '/sessions',
        { ...(options['no-digest'] ? { digestExcluded: true } : {}), ...Object.fromEntries(
          ['provider', 'project-path', 'model', 'effort', 'title', 'permission-mode', 'client-token']
            .filter((key) => options[key] !== undefined)
            .map((key) => [kebabToCamelCase(key), options[key]]),
        ) },
      );
      case 'send': return context.request('POST', session + '/messages', {
        message: await context.message(options),
        effort: options.effort,
        ifBusy: options['if-busy'] ?? 'queue',
        clientToken: options['client-token'],
      });
      case 'archive':
      case 'restore': return context.request('POST', session + '/' + command, {});
      case 'delete': return context.request('DELETE', session + '?permanent=true');
      case 'message list': return context.list(session + '/messages', options);
      case 'submission show': return context.request('GET', submission);
      case 'submission wait': return context.wait(submission, options);
      case 'submission cancel': return context.request('POST', submission + '/cancel', {});
      default: context.fail('INVALID_COMMAND', command);
    }
  },
};
