import type { CliCommandDefinition, CliCommandFamily, SessionCliOptions } from './cli-command-framework.js';
import { kebabToCamelCase, MESSAGE_SOURCE_OPTIONS } from './cli-command-framework.js';

const DEFINITION = [
  'name',
  ...MESSAGE_SOURCE_OPTIONS,
  'cron',
  'run-at',
  'timezone',
  'misfire-policy',
  'model',
  'permission-mode',
];
const ID = ['schedule-id'];
const PAGE = ['max-items', 'starting-token'];

/** Session CLI's common parser uses these named-only schedule commands. */
const SCHEDULE_COMMANDS: Record<string, CliCommandDefinition> = {
  create: {
    options: [...DEFINITION, 'session-id', 'paused', 'client-token'],
    required: ['name', 'session-id', 'timezone'],
    description: 'Schedule prompts in an existing session; choose --cron or --run-at.',
  },
  list: { options: PAGE, description: 'List your active and paused schedules.' },
  show: { options: ID, required: ID, description: 'Show a schedule and its revision.' },
  update: {
    options: [...ID, ...DEFINITION, 'session-id', 'revision', 'inherit-model', 'inherit-permission-mode'],
    required: [...ID, 'revision'],
    description: 'Edit future occurrences; revision is required to prevent lost edits.',
  },
  'rotate-session': {
    options: [...ID, 'revision', 'no-archive-previous', 'client-token'],
    required: [...ID, 'revision'],
    description: 'Switch to a fresh session with the same settings. Archive the old one unless --no-archive-previous.',
  },
  pause: {
    options: ID,
    required: ID,
    description: 'Stop future triggers; existing submissions continue.',
  },
  resume: { options: ID, required: ID, description: 'Resume from the next future occurrence.' },
  delete: {
    options: ID,
    required: ID,
    description: 'Remove a schedule; execution history and existing submissions remain.',
  },
  run: {
    options: [...ID, 'client-token'],
    required: ID,
    description: 'Trigger now without changing the next scheduled time.',
  },
  preview: {
    options: ['cron', 'run-at', 'timezone'],
    required: ['timezone'],
    description: 'Preview the next five occurrences.',
  },
  'run list': {
    options: [...ID, ...PAGE],
    required: ID,
    description: 'List execution records, including skipped triggers.',
  },
  'run show': {
    options: [...ID, 'run-id'],
    required: [...ID, 'run-id'],
    description: 'Read an execution and its state; the reply is in the session.',
  },
  'run cancel': {
    options: [...ID, 'run-id'],
    required: [...ID, 'run-id'],
    description: 'Cancel only this execution; future triggers remain enabled.',
  },
};

async function buildScheduleInput(
  command: string,
  options: SessionCliOptions,
  context: Parameters<CliCommandFamily['execute']>[2],
) {
  const input: Record<string, unknown> = {};
  for (const key of ['name', 'session-id', 'cron', 'run-at', 'timezone', 'misfire-policy', 'model', 'permission-mode', 'client-token']) {
    if (options[key] !== undefined) {
      input[kebabToCamelCase(key)] = options[key];
    }
  }
  if (MESSAGE_SOURCE_OPTIONS.some((key) => options[key] !== undefined)) {
    input.message = await context.message(options);
  }
  if (options.cron) input.runAt = null;
  if (options['run-at']) input.cron = null;
  if (options['inherit-model']) input.model = null;
  if (options['inherit-permission-mode']) input.permissionMode = null;
  if (command === 'update') input.revision = context.numberOption(options, 'revision', 0);
  if (command === 'create') input.enabled = !options.paused;
  return input;
}

// Consumed by session-cli.ts to register the `cloudcli schedule` command family.
export const SCHEDULE_COMMAND_FAMILY: CliCommandFamily = {
  commands: SCHEDULE_COMMANDS,
  booleans: ['stdin', 'paused', 'no-archive-previous', 'inherit-model', 'inherit-permission-mode'],
  listQueryKeys: ['starting-token'],
  helpLines: [
    'Timing: exactly one of --cron (five numeric fields) or --run-at (ISO timestamp with offset), plus --timezone.',
    'Missed occurrences: --misfire-policy skip|latest (default skip). An unfinished previous execution skips the next trigger.',
    'create/run/rotate-session: --client-token deduplicates retries. run success acknowledges enqueue, not model completion; use run show.',
    'Update and rotate-session require --revision from show. Use update --session-id to rebind. Use --inherit-model/--inherit-permission-mode to clear overrides.',
    'Pause/delete only stop future triggers; use run cancel to stop an existing execution.',
  ],
  validate(command, options, fail) {
    const messages = MESSAGE_SOURCE_OPTIONS.filter((key) => options[key] !== undefined).length;
    if ((command === 'create' && messages !== 1) || messages > 1) {
      fail('INVALID_ARGUMENT', 'Specify exactly one message source when creating; at most one when updating.');
    }
    const timingCount = ['cron', 'run-at'].filter((key) => options[key] !== undefined).length;
    if ((['create', 'preview'].includes(command) && timingCount !== 1) || timingCount > 1) {
      fail('INVALID_ARGUMENT', 'Specify exactly one of --cron or --run-at.');
    }
    if ((options['inherit-model'] && options.model) || (options['inherit-permission-mode'] && options['permission-mode'])) {
      fail('INVALID_ARGUMENT', 'An explicit override and inherit flag are mutually exclusive.');
    }
  },
  async execute(command, options, context) {
    const resource = '/schedules/' + encodeURIComponent(String(options['schedule-id']));
    const runResource = resource + '/runs/' + encodeURIComponent(String(options['run-id']));
    switch (command) {
      case 'list': return context.list('/schedules', options);
      case 'show': return context.request('GET', resource);
      case 'create': return context.request('POST', '/schedules', await buildScheduleInput(command, options, context));
      case 'update': return context.request('PATCH', resource, await buildScheduleInput(command, options, context));
      case 'preview': return context.request('POST', '/schedules/preview', await buildScheduleInput(command, options, context));
      case 'rotate-session': return context.request('POST', resource + '/rotate-session', {
        revision: context.numberOption(options, 'revision', 0),
        archivePrevious: !options['no-archive-previous'],
        clientToken: options['client-token'],
      });
      case 'pause':
      case 'resume': return context.request('POST', resource + '/' + command, {});
      case 'delete': return context.request('DELETE', resource);
      case 'run': return context.request('POST', resource + '/run', { clientToken: options['client-token'] });
      case 'run list': return context.list(resource + '/runs', options);
      case 'run show': return context.request('GET', runResource);
      case 'run cancel': return context.request('POST', runResource + '/cancel', {});
      default: context.fail('INVALID_COMMAND', command);
    }
  },
};
