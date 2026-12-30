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
      description: 'Show status, latest session, summary, pending question, artifacts and recent sensor checks.',
    },
    'task runs': {
      options: ['task-id', 'before-run', 'max-items', 'starting-token'], required: ['task-id'],
      description: 'List runs newest first with timing, role, sessionId, trigger, error, events and probe.',
    },
  },
  booleans: [],
  listQueryKeys: ['search', 'status', 'since', 'until', 'starting-token'],
  helpLines: [
    'Read-only. A valid user API key can read your own tasks only.',
    'Use --output table for a brief overview or --output json for diagnostic text.',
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
      case 'task show': {
        const row = await context.request('GET', task);
        if (options.output !== 'table' || options.query) return row;
        return { revision: row.revision, status: row.status, latestSessionId: row.latestSessionId,
          state: row.latestSessionRunState, detail: row.question || row.summary };
      }
      case 'task runs': {
        const page = await context.list(task + '/runs', options, 'beforeRun');
        if (options.output !== 'table' || options.query) return page;
        return page.items.map(item => {
          const row = item as Record<string, unknown>;
          return { createdAt: row.createdAt, status: row.status ?? row.state, role: row.role,
            sessionId: row.sessionId, detail: row.error || row.summary };
        });
      }
      default: return context.fail('INVALID_COMMAND', command);
    }
  },
};
