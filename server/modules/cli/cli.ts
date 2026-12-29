#!/usr/bin/env node

async function runCli(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'skill') {
    const { runSkillCommand } = await import('./skill-command.js');
    return runSkillCommand(argv.slice(1));
  }
  // Direct HTTP client invocations skip server env bootstrap. Leading global flags
  // still go through the full CLI application.
  if (argv[0] === 'session' || argv[0] === 'roz') {
    const { runAutomationCli } = await import('./automation-cli.js');
    return runAutomationCli(argv[0], argv.slice(1));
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
