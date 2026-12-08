import type { CliCommandDefinition, CliCommandFamily, CliCommandFamilyName } from './cli-command-framework.js';
import {
  formatFamilyHelp,
  kebabToCamelCase,
  MESSAGE_SOURCE_OPTIONS,
  parseFamilyCommand,
} from './cli-command-framework.js';
import { SCHEDULE_COMMAND_FAMILY } from './schedule-command.js';

const SESSION_COMMANDS: Record<string, CliCommandDefinition> = {
  list: { options: ['provider', 'project-path', 'search', 'archive-state', 'execution-state', 'max-items', 'starting-token'], description: 'List sessions (automatically follows pagination unless max-items is set).' },
  show: { options: ['session-id'], required: ['session-id'], description: 'Show one CloudCLI session.' },
  create: { options: ['provider', 'project-path', 'model', 'effort', 'title', 'permission-mode', 'client-token'], required: ['provider', 'project-path'], description: 'Create an empty session without starting a model.' },
  send: { options: ['session-id', ...MESSAGE_SOURCE_OPTIONS, 'effort', 'if-busy', 'client-token'], required: ['session-id'], description: 'Accept a durable message submission; return without waiting for execution.' },
  archive: { options: ['session-id'], required: ['session-id'], description: 'Archive an idle session without deleting its native data.' },
  restore: { options: ['session-id'], required: ['session-id'], description: 'Restore an archived session.' },
  delete: { options: ['session-id', 'permanent'], required: ['session-id', 'permanent'], description: 'Permanently delete the app session and native provider data.' },
  'message list': { options: ['session-id', 'max-items', 'starting-token'], required: ['session-id'], description: 'Read session history.' },
  'submission show': { options: ['session-id', 'submission-id'], required: ['session-id', 'submission-id'], description: 'Read a submission state and result, including a failed result.' },
  'submission wait': { options: ['session-id', 'submission-id', 'timeout-seconds'], required: ['session-id', 'submission-id'], description: 'Wait for a submission; exit nonzero unless it succeeds.' },
  'submission cancel': { options: ['session-id', 'submission-id'], required: ['session-id', 'submission-id'], description: 'Cancel this queued submission or stop its own active run.' },
};

const SESSION_COMMAND_FAMILY: CliCommandFamily = {
  commands: SESSION_COMMANDS,
  booleans: ['stdin', 'permanent'],
  listQueryKeys: ['provider', 'project-path', 'search', 'archive-state', 'execution-state', 'starting-token'],
  helpLines: [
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
        Object.fromEntries(
          ['provider', 'project-path', 'model', 'effort', 'title', 'permission-mode', 'client-token']
            .filter((key) => options[key] !== undefined)
            .map((key) => [kebabToCamelCase(key), options[key]]),
        ),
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

const FAMILIES: Record<CliCommandFamilyName, CliCommandFamily> = {
  session: SESSION_COMMAND_FAMILY,
  schedule: SCHEDULE_COMMAND_FAMILY,
};

// Consumed by session-cli.ts to resolve the active session or schedule command family descriptor.
export function resolveCliFamily(family: CliCommandFamilyName): CliCommandFamily {
  return FAMILIES[family];
}

// Consumed by session-cli.ts and CLI command tests to parse session or schedule subcommand arguments.
export function parseSessionCommand(args: string[], family: CliCommandFamilyName = 'session') {
  return parseFamilyCommand(args, family, FAMILIES[family]);
}

// Consumed by session-cli.ts and CLI command tests to render session or schedule help text.
export function sessionHelp(command: string, family: CliCommandFamilyName = 'session'): string {
  return formatFamilyHelp(command, family, FAMILIES[family]);
}
