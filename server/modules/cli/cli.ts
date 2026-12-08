#!/usr/bin/env node

type FastPathSubcommand = {
  family: 'session' | 'schedule';
  args: string[];
};

// Keep top-level fast-path matching inline (zero static sibling imports) so direct
// `cloudcli session|schedule` invocations skip server env bootstrap, while leading
// server flags (`--port`, `--database-path`, `--help`, `--version`) route through
// the full CLI application without being silently ignored.
function resolveFastPathSubcommand(args: string[]): FastPathSubcommand | null {
  const first = args[0];
  if (first === 'session' || first === 'schedule') {
    return { family: first, args: args.slice(1) };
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
