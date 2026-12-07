import { parseArgs } from 'node:util';

import type { SessionCliOptions } from '@/shared/types.js';

import {
  SCHEDULE_COMMAND_FAMILY,
  type CliCommandDefinition,
  type CliCommandFamily,
} from './schedule-command.js';

const GLOBAL = ['output', 'query', 'endpoint', 'config-file', 'debug', 'only-show-errors', 'help'];
const GLOBAL_BOOLEANS = ['debug', 'only-show-errors', 'help'];
const MESSAGE = ['message', 'message-file', 'stdin'];

const SESSION_COMMANDS: Record<string, CliCommandDefinition> = {
  list: { options: ['provider', 'project-path', 'search', 'archive-state', 'execution-state', 'max-items', 'starting-token'], description: 'List sessions (automatically follows pagination unless max-items is set).' },
  show: { options: ['session-id'], required: ['session-id'], description: 'Show one CloudCLI session.' },
  create: { options: ['provider', 'project-path', 'model', 'effort', 'title', 'permission-mode', 'client-token'], required: ['provider', 'project-path'], description: 'Create an empty session without starting a model.' },
  send: { options: ['session-id', ...MESSAGE, 'effort', 'if-busy', 'client-token'], required: ['session-id'], description: 'Accept a durable message submission; return without waiting for execution.' },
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
  helpLines: [
    'create: --effort sets the session reasoning level. send: --effort overrides it for one submission.',
    'send: --if-busy queue|reject (default queue). --client-token deduplicates create/send requests.',
    'wait: --timeout-seconds defaults to 1800; timeout or Ctrl-C never cancels the server job.',
  ],
  validate(command, options, fail) {
    if (command === 'send' && MESSAGE.filter((key) => options[key] !== undefined).length !== 1) {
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
            .map((key) => [key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), options[key]]),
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

const FAMILIES: Record<'session' | 'schedule', CliCommandFamily> = {
  session: SESSION_COMMAND_FAMILY,
  schedule: SCHEDULE_COMMAND_FAMILY,
};

/** Resolves a CLI command family descriptor. Used by `session-cli.ts`. */
export function resolveCliFamily(family: 'session' | 'schedule'): CliCommandFamily {
  return FAMILIES[family];
}

/** CLI-local errors retain a stable machine code and a documented exit status. */
export class SessionCliError extends Error {
  constructor(public code: string, message: string, public exitCode = 2) { super(message); }
}

const throwCliError = (code: string, message: string, exitCode = 2): never => {
  throw new SessionCliError(code, message, exitCode);
};

/** Strict parser for the session/schedule command trees: business values are always named options. */
export function parseSessionCommand(args: string[], family: 'session' | 'schedule' = 'session') {
  const familyConfig = FAMILIES[family];
  const booleans = new Set([...GLOBAL_BOOLEANS, ...familyConfig.booleans]);
  const names = new Set([...GLOBAL, ...Object.values(familyConfig.commands).flatMap((definition) => definition.options)]);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: Object.fromEntries([...names].map((name) => [name, { type: booleans.has(name) ? 'boolean' : 'string' }])),
    });
  } catch (error) {
    throw new SessionCliError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error));
  }
  const command = parsed.positionals.join(' ');
  const definition = familyConfig.commands[command];
  const options = parsed.values as SessionCliOptions;
  if (!definition && !(options.help && !command)) {
    throw new SessionCliError('INVALID_COMMAND', `Unknown command or positional argument: ${command}. Use cloudcli ${family} --help.`);
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) {
      throw new SessionCliError('INVALID_ARGUMENT', `Repeated option: --${token.name}`);
    }
    seen.add(token.name);
    if (!GLOBAL.includes(token.name) && !definition?.options.includes(token.name)) {
      throw new SessionCliError('INVALID_ARGUMENT', `--${token.name} is not valid for ${command}.`);
    }
  }
  if (!options.help) {
    for (const key of definition?.required ?? []) {
      if (!options[key]) {
        throw new SessionCliError('INVALID_ARGUMENT', `--${key} is required.`);
      }
    }
    for (const [name, value] of Object.entries(options)) {
      if (typeof value === 'string' && !value.trim()) {
        throw new SessionCliError('INVALID_ARGUMENT', `--${name} must not be empty.`);
      }
    }
    familyConfig.validate(command, options, throwCliError);
  }
  if (options.output && !['json', 'table', 'tsv'].includes(String(options.output))) {
    throw new SessionCliError('INVALID_ARGUMENT', '--output must be json, table or tsv.');
  }
  return { command, options };
}

/** Help shared by the CLI entrypoint and command contract tests. */
export function sessionHelp(command: string, family: 'session' | 'schedule' = 'session'): string {
  const familyConfig = FAMILIES[family];
  const booleans = new Set([...GLOBAL_BOOLEANS, ...familyConfig.booleans]);
  const commands = command ? [[command, familyConfig.commands[command]] as const] : Object.entries(familyConfig.commands);
  return [
    `Usage: cloudcli ${family} <command> [named options]`,
    '',
    ...commands.flatMap(([name, definition]) => [
      `${name}: ${definition.description}`,
      `  ${definition.options.map((option) => `--${option}${booleans.has(option) ? '' : ' <value>'}`).join(' ')}`,
      `  Required: ${(definition.required ?? []).map((key) => '--' + key).join(', ') || 'none'}`,
    ]),
    '',
    'Global: --output json|table|tsv (default json), --query <JMESPath>, --endpoint <URL>, --config-file <path>, --debug, --only-show-errors, --help',
    'Credentials: CLOUDCLI_API_KEY or apiKey in ~/.config/cloudcli/cli.json (mode 0600).',
    'Endpoint: --endpoint > CLOUDCLI_ENDPOINT > config.endpoint > http://127.0.0.1:3001.',
    'Permission modes: default, auto, accept-edits, bypass-permissions, plan (provider-specific).',
    'Pagination: --max-items limits total output; resume using nextToken as --starting-token.',
    ...familyConfig.helpLines,
    'Exit: 0 success; 2 arguments; 3 not found; 4 authentication; 5 conflict; 6 transport/config; 7 execution failed; 8 wait timeout; 130 interrupted.',
    'Use CloudCLI session IDs, not provider-native IDs. Project paths refer to the server; message files are local.',
  ].join('\n');
}
