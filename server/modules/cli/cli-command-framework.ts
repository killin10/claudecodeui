import { parseArgs } from 'node:util';

/** Parsed named CLI options shared across the CLI module's command parser, HTTP client, and executor; undefined means omitted. */
export type SessionCliOptions = Record<string, string | boolean | undefined>;

const GLOBAL_OPTIONS = ['output', 'query', 'endpoint', 'config-file', 'debug', 'only-show-errors', 'help'] as const;
const GLOBAL_BOOLEANS = ['debug', 'only-show-errors', 'help'] as const;

// Consumed by cli.service.ts, session-command.ts, and session-cli.ts to type automation command families.
export type CliCommandFamilyName = 'session' | 'schedule';

// Consumed by session-command.ts and schedule-command.ts to declare named-option subcommand contracts.
export type CliCommandDefinition = {
  options: string[];
  required?: string[];
  description: string;
};

type CliExecutionContext = {
  request: (method: string, resource: string, body?: unknown, timeoutMs?: number) => Promise<Record<string, unknown>>;
  list: (resource: string, options: SessionCliOptions) => Promise<{ items: unknown[]; nextToken: string | null }>;
  message: (options: SessionCliOptions) => Promise<string>;
  wait: (resource: string, options: SessionCliOptions) => Promise<Record<string, unknown>>;
  numberOption: (options: SessionCliOptions, name: string, fallback: number) => number;
  fail: (code: string, message: string, exitCode?: number) => never;
};

// Consumed by session-command.ts, schedule-command.ts, and session-cli.ts to register and dispatch command families.
export type CliCommandFamily = {
  commands: Record<string, CliCommandDefinition>;
  booleans: readonly string[];
  listQueryKeys: readonly string[];
  helpLines: readonly string[];
  validate: (
    command: string,
    options: SessionCliOptions,
    fail: (code: string, message: string) => never,
  ) => void;
  execute: (
    command: string,
    options: SessionCliOptions,
    context: CliExecutionContext,
  ) => Promise<unknown>;
};

// Consumed by session-command.ts and schedule-command.ts to share mutually exclusive message-input options.
export const MESSAGE_SOURCE_OPTIONS = ['message', 'message-file', 'stdin'] as const;

// Consumed by session-cli.ts, session-command.ts, and schedule-command.ts to convert CLI flag names to camelCase API keys.
export function kebabToCamelCase(key: string): string {
  return key.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
}

// Consumed by session-cli.ts, session-client.ts, and cli-command-framework.ts to carry stable machine error codes and exit codes.
export class SessionCliError extends Error {
  constructor(public code: string, message: string, public exitCode = 2) {
    super(message);
  }
}

const throwCliError = (code: string, message: string, exitCode = 2): never => {
  throw new SessionCliError(code, message, exitCode);
};

// Consumed by session-cli.ts to strictly parse named options for any registered CLI command family.
export function parseFamilyCommand(
  args: string[],
  family: CliCommandFamilyName,
  familyConfig: CliCommandFamily,
): { command: string; options: SessionCliOptions } {
  const booleans = new Set<string>([...GLOBAL_BOOLEANS, ...familyConfig.booleans]);
  const names = new Set<string>([
    ...GLOBAL_OPTIONS,
    ...Object.values(familyConfig.commands).flatMap((definition) => definition.options),
  ]);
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
    if (!(GLOBAL_OPTIONS as readonly string[]).includes(token.name) && !definition?.options.includes(token.name)) {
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

// Consumed by session-cli.ts to render CLI help text for any registered command family.
export function formatFamilyHelp(
  command: string,
  family: CliCommandFamilyName,
  familyConfig: CliCommandFamily,
): string {
  const booleans = new Set<string>([...GLOBAL_BOOLEANS, ...familyConfig.booleans]);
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
