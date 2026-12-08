#!/usr/bin/env node

type FastPathSubcommand = {
  family: 'session' | 'schedule';
  args: string[];
};

// Keep top-level flag scanning inline (zero static sibling imports) so session/schedule
// invocations avoid bootstrapping server environment and isolated CLI bootstrap tests stay self-contained.
function resolveFastPathSubcommand(args: string[]): FastPathSubcommand | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' || arg === '-p' || arg === '--database-path') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=') || arg.startsWith('--database-path=')) {
      continue;
    }
    if (arg === '--help' || arg === '-h' || arg === '--version' || arg === '-v') {
      return null;
    }
    if (arg === 'session' || arg === 'schedule') {
      return { family: arg, args: args.slice(i + 1) };
    }
    if (!arg.startsWith('-')) {
      return null;
    }
  }
  return null;
}

async function runCli(): Promise<number> {
  const argv = process.argv.slice(2);
  const fastPath = resolveFastPathSubcommand(argv);
  if (fastPath) {
    const { runSessionCli } = await import('./session-cli.js');
    return runSessionCli(fastPath.args, fastPath.family);
  }
  // Bootstrap the server environment only for the original server commands.
  // eslint-disable-next-line boundaries/no-unknown
  await import('../../load-env.js');
  const { createCliApplication } = await import('./index.js');
  return createCliApplication().run(argv);
}

runCli().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error('\n❌ Error:', message);
  process.exitCode = 1;
});
