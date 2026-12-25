#!/usr/bin/env node

async function runCli(): Promise<number> {
  const argv = process.argv.slice(2);
  // Direct session invocations skip server env bootstrap. Leading global flags
  // still go through the full CLI application.
  if (argv[0] === 'session') {
    const { runSessionCli } = await import('./session-cli.js');
    return runSessionCli(argv.slice(1));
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
