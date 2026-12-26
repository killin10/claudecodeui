import assert from 'node:assert/strict';
import test from 'node:test';

import { formatFamilyHelp, parseFamilyCommand } from '../cli-command-framework.js';
import { SESSION_COMMAND_FAMILY } from '../session-command.js';

const parseSessionCommand = (args: string[]) => parseFamilyCommand(args, SESSION_COMMAND_FAMILY);
const sessionHelp = (command: string) => formatFamilyHelp(command, SESSION_COMMAND_FAMILY);

test('session IDs are named and options are order independent', () => {
  const parsed = parseSessionCommand(['--output', 'json', 'show', '--session-id=abc']);
  assert.equal(parsed.command, 'show');
  assert.equal(parsed.options['session-id'], 'abc');
  assert.throws(() => parseSessionCommand(['show', 'abc']), /positional/);
});

test('unknown, irrelevant and repeated arguments fail before making requests', () => {
  for (const args of [['show', '--session-id', 'a', '--oops'], ['show', '--session-id', 'a', '--model', 'b'], ['show', '--session-id', 'a', '--session-id', 'b']]) {
    assert.throws(() => parseSessionCommand(args));
  }
});

test('mutations require explicit IDs and permanent intent; message sources are exclusive', () => {
  assert.throws(() => parseSessionCommand(['delete', '--session-id', 'a']), /permanent/);
  assert.throws(() => parseSessionCommand(['archive']), /session-id/);
  assert.throws(() => parseSessionCommand(['send', '--session-id', 'a']), /exactly one/);
  assert.throws(() => parseSessionCommand(['send', '--session-id', 'a', '--stdin', '--message', 'text']), /exactly one/);
  assert.equal(parseSessionCommand(['send', '--session-id', 'a', '--message', '$(literal)']).options.message, '$(literal)');
});

test('create --no-digest is a valueless option limited to creation', () => {
  const create = ['create','--project-path','/tmp','--provider','pi'];
  assert.equal(parseSessionCommand([...create,'--no-digest']).options['no-digest'],true);
  for (const extra of [['--no-digest','false'],['--no-digest=true'],['--no-digest','--no-digest']]) {
    assert.throws(() => parseSessionCommand([...create,...extra]));
  }
  assert.throws(() => parseSessionCommand(['show','--session-id','s','--no-digest']));
  assert.match(sessionHelp('create'),/--no-digest/);
});

test('help documents return codes, credentials and timeout behavior', () => {
  assert.equal(parseSessionCommand(['--help']).options.help, true);
  const help = sessionHelp('submission wait');
  assert.match(help, /timeout/);
  assert.match(help, /never cancels/);
  assert.match(help, /CLOUDCLI_API_KEY/);
});
