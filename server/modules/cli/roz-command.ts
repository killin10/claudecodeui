import type { CliCommandFamily } from '@/shared/index.js';

// The automation CLI runner exposes only these named reads, never an arbitrary method or URL.
export const ROZ_COMMAND_FAMILY: CliCommandFamily = {
  name: 'roz',
  apiPath: '/api/roz-read/v1',
  commands: {
    'task list': {
      options: ['search', 'status', 'since', 'until', 'max-items', 'starting-token'],
      description: 'List tasks by title, status and update time (ISO dates).',
    },
    'task show': {
      options: ['task-id'], required: ['task-id'],
      description: 'Show revision, progress, pending input, artifact index and link.',
    },
    'task runs': {
      options: ['task-id', 'before-run', 'max-items', 'starting-token'], required: ['task-id'],
      description: 'List runs newest first with timing, state and report outcome.',
    },
  },
  booleans: [],
  listQueryKeys: ['search', 'status', 'since', 'until', 'starting-token'],
  helpLines: [
    'Read-only. Disabled by default. The server must list the numeric key ID in CLOUDCLI_ROZ_READ_KEY_IDS.',
    'Use the ID from authenticated Settings (GET /api/settings/api-keys), not the secret value.',
    'Search: --search matches visible titles. --query filters results locally.',
    'Runs: --before-run <run ID> can replace --starting-token to read older runs.',
  ],
  validate(command, options, fail) {
    if (options['before-run'] && options['starting-token']) {
      fail('INVALID_ARGUMENT', 'Use either --before-run or --starting-token.');
    }
    const ids = ['task-id', 'before-run'];
    if (command === 'task runs') ids.push('starting-token');
    for (const name of ids) {
      if (options[name] && !/^[\w-]{1,128}$/.test(String(options[name]))) {
        fail('INVALID_ARGUMENT', `Invalid --${name}.`);
      }
    }
  },
  async execute(command, options, context) {
    const task = '/tasks/' + encodeURIComponent(String(options['task-id']));
    switch (command) {
      case 'task list': return context.list('/tasks', options);
      case 'task show': return context.request('GET', task);
      case 'task runs': return context.list(task + '/runs', options, 'beforeRun');
      default: return context.fail('INVALID_COMMAND', command);
    }
  },
};
