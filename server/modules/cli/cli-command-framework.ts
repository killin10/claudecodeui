import { parseArgs } from 'node:util';

import type { CliCommandFamily, CliOptions } from '@/shared/index.js';

const GLOBAL_OPTIONS = ['output', 'query', 'endpoint', 'config-file', 'debug', 'only-show-errors', 'help'] as const;
const GLOBAL_BOOLEANS = ['debug', 'only-show-errors', 'help'] as const;

// Consumed by session-command.ts to validate mutually exclusive message inputs.
export const MESSAGE_SOURCE_OPTIONS = ['message', 'message-file', 'stdin'] as const;

// Consumed by automation-cli.ts and session-command.ts to convert CLI flag names to camelCase API keys.
export function kebabToCamelCase(key: string): string {
  return key.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
}

// Consumed by automation-cli.ts, automation-client.ts, and cli-command-framework.ts to carry stable machine error codes and exit codes.
export class CliError extends Error {
  constructor(public code: string, message: string, public exitCode = 2) {
    super(message);
  }
}

const throwCliError = (code: string, message: string, exitCode = 2): never => {
  throw new CliError(code, message, exitCode);
};

// Consumed by automation-cli.ts to strictly parse named family options.
export function parseFamilyCommand(
  args: string[],
  familyConfig: CliCommandFamily,
): { command: string; options: CliOptions } {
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
    throw new CliError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error));
  }
  const command = parsed.positionals.join(' ');
  const definition = Object.hasOwn(familyConfig.commands, command) ? familyConfig.commands[command] : undefined;
  const options = parsed.values as CliOptions;
  if (!definition && !(options.help && !command)) {
    throw new CliError('INVALID_COMMAND', `Unknown command or positional argument: ${command}. Use cloudcli ${familyConfig.name} --help.`);
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) {
      throw new CliError('INVALID_ARGUMENT', `Repeated option: --${token.name}`);
    }
    seen.add(token.name);
    if (!(GLOBAL_OPTIONS as readonly string[]).includes(token.name) && !definition?.options.includes(token.name)) {
      throw new CliError('INVALID_ARGUMENT', `--${token.name} is not valid for ${command}.`);
    }
  }
  if (!options.help) {
    for (const key of definition?.required ?? []) {
      if (!options[key]) {
        throw new CliError('INVALID_ARGUMENT', `--${key} is required.`);
      }
    }
    for (const [name, value] of Object.entries(options)) {
      if (typeof value === 'string' && !value.trim()) {
        throw new CliError('INVALID_ARGUMENT', `--${name} must not be empty.`);
      }
    }
    familyConfig.validate(command, options, throwCliError);
  }
  if (options.output && !['json', 'table', 'tsv'].includes(String(options.output))) {
    throw new CliError('INVALID_ARGUMENT', '--output must be json, table or tsv.');
  }
  return { command, options };
}

// Consumed by automation-cli.ts to render family help.
export function formatFamilyHelp(
  command: string,
  familyConfig: CliCommandFamily,
): string {
  const booleans = new Set<string>([...GLOBAL_BOOLEANS, ...familyConfig.booleans]);
  const commands = command ? [[command, familyConfig.commands[command]] as const] : Object.entries(familyConfig.commands);
  return [
    `Usage: cloudcli ${familyConfig.name} <command> [named options]`,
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
    'Pagination: --max-items limits total output; resume using nextToken as --starting-token.',
    ...familyConfig.helpLines,
    'Exit: 0 success; 2 arguments; 3 not found; 4 authentication; 5 conflict; 6 transport/config; 7 execution failed; 8 wait timeout; 130 interrupted.',
  ].join('\n');
}
