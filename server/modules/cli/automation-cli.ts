import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import jmespath from 'jmespath';

import type { CliCommandFamily, CliOptions } from '@/shared/index.js';

import { createAutomationClient } from './automation-client.js';
import { formatFamilyHelp, kebabToCamelCase, parseFamilyCommand, CliError } from './cli-command-framework.js';
import { ROZ_COMMAND_FAMILY } from './roz-command.js';
import { SESSION_COMMAND_FAMILY } from './session-command.js';

type Request = Awaited<ReturnType<typeof createAutomationClient>>;

function numberOption(options: CliOptions, name: string, fallback: number): number {
  if (options[name] === undefined) {
    return fallback;
  }
  const text = String(options[name]);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) {
    throw new CliError('INVALID_ARGUMENT', `--${name} must be a positive integer.`);
  }
  return Number(text);
}

function queryParameters(options: CliOptions, allowedQueryKeys: readonly string[]): URLSearchParams {
  const query = new URLSearchParams();
  for (const key of allowedQueryKeys) {
    if (options[key] !== undefined) {
      query.set(kebabToCamelCase(key), String(options[key]));
    }
  }
  return query;
}

async function list(
  request: Request,
  resource: string,
  options: CliOptions,
  allowedQueryKeys: readonly string[],
  cursor?: 'beforeRun',
) {
  const max = numberOption(options, 'max-items', Infinity);
  const query = queryParameters(options, allowedQueryKeys);
  if (cursor) {
    query.delete('startingToken');
    const anchor = options['before-run'] ?? options['starting-token'];
    if (anchor) query.set(cursor, String(anchor));
  }
  const items: unknown[] = [];
  const seen = new Set<string>();
  let nextToken: string | null = null;
  do {
    query.set('maxItems', String(Math.min(100, max - items.length)));
    const page = await request('GET', resource + '?' + query);
    const token = page[cursor ?? 'nextToken'];
    if (!Array.isArray(page.items) || !(token === null || typeof token === 'string')) {
      throw new CliError('INVALID_RESPONSE', 'Invalid paginated response.', 6);
    }
    items.push(...page.items);
    nextToken = token;
    if (nextToken) {
      if (seen.has(nextToken)) {
        throw new CliError('INVALID_RESPONSE', 'Server repeated its pagination token.', 6);
      }
      seen.add(nextToken);
      query.set(cursor ?? 'startingToken', nextToken);
    }
  } while (nextToken && items.length < max);
  return { items, nextToken };
}

async function message(options: CliOptions): Promise<string> {
  let value: string;
  if (options['message-file']) {
    const file = String(options['message-file']);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 4000000) {
      throw new CliError('INVALID_ARGUMENT', 'Message file must be a regular file smaller than 4 MB.');
    }
    value = await fs.readFile(file, 'utf8');
  } else if (options.stdin) {
    if (process.stdin.isTTY) {
      throw new CliError('INVALID_ARGUMENT', '--stdin requires piped or redirected input.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += Buffer.byteLength(chunk);
      if (size > 4000000) {
        throw new CliError('INVALID_ARGUMENT', 'Message input is too large.');
      }
      chunks.push(Buffer.from(chunk));
    }
    value = Buffer.concat(chunks).toString('utf8');
  } else {
    value = String(options.message);
  }
  if (!value.trim() || value.length > 1000000) {
    throw new CliError('INVALID_ARGUMENT', 'Message must contain 1–1,000,000 characters.');
  }
  return value;
}

async function wait(request: Request, resource: string, options: CliOptions) {
  const deadline = Date.now() + numberOption(options, 'timeout-seconds', 1800) * 1000;
  while (Date.now() < deadline) {
    let result: Record<string, unknown>;
    try {
      result = await request('GET', resource, undefined, Math.max(1, Math.min(30000, deadline - Date.now())));
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new CliError('WAIT_TIMEOUT', 'Wait timed out; the server submission was not cancelled.', 8);
      }
      throw error;
    }
    if (result.state === 'succeeded') {
      return result;
    }
    if (['failed', 'cancelled', 'interrupted'].includes(String(result.state))) {
      throw new CliError('SUBMISSION_FAILED', `${result.state}: ${result.error ?? 'Submission did not succeed.'}`, 7);
    }
    if (!['queued', 'running', 'waiting-for-input'].includes(String(result.state))) {
      throw new CliError('INVALID_RESPONSE', 'Unknown submission state.', 6);
    }
    await delay(Math.max(0, Math.min(1000, deadline - Date.now())));
  }
  throw new CliError('WAIT_TIMEOUT', 'Wait timed out; the server submission was not cancelled.', 8);
}

function render(value: unknown, format: string): string {
  if (format === 'json') {
    return JSON.stringify(value, null, 2);
  }
  const data = value as { items?: unknown[] } | null;
  const rows = Array.isArray(value) ? value : Array.isArray(data?.items) ? data.items : [value];
  const keys = rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : [];
  const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/[\t\r\n]/g, ' ');
  const lines = rows.map((row) => keys.length ? keys.map((key) => cell((row as Record<string, unknown>)[key])) : [cell(row)]);
  if (format === 'tsv') {
    return lines.map((line) => line.join('\t')).join('\n');
  }
  if (keys.length) {
    lines.unshift(keys);
  }
  const widths = keys.map((_, i) => Math.min(60, Math.max(...lines.map((line) => line[i].length))));
  return lines.map((line) => line.map((part, i) => part.length > 60 ? part.slice(0, 57) + '...' : part.padEnd(widths[i] ?? part.length)).join('  ')).join('\n');
}

// cli.ts and cli.module.ts dispatch both HTTP families without server or database imports.
export async function runAutomationCli(family: CliCommandFamily['name'], args: string[]): Promise<number> {
  const familyConfig = family === 'roz' ? ROZ_COMMAND_FAMILY : SESSION_COMMAND_FAMILY;
  try {
    const { command, options } = parseFamilyCommand(args, familyConfig);
    if (options.help) {
      process.stdout.write(formatFamilyHelp(command, familyConfig) + '\n');
      return 0;
    }
    if (options.query) {
      try {
        (jmespath as typeof jmespath & { compile(expression: string): unknown }).compile(String(options.query));
      } catch {
        throw new CliError('INVALID_QUERY', 'Invalid JMESPath query.');
      }
    }
    const request = await createAutomationClient(options, familyConfig.apiPath);
    const allowedQueryKeys = familyConfig.listQueryKeys.filter(
      (key) => familyConfig.commands[command]?.options.includes(key) ?? false,
    );
    const result = await familyConfig.execute(command, options, {
      request,
      list: (resource, listOptions, cursor) => list(request, resource, listOptions, allowedQueryKeys, cursor),
      message,
      wait: (resource, waitOptions) => wait(request, resource, waitOptions),
      fail: (code, errorMessage, exitCode = 2) => { throw new CliError(code, errorMessage, exitCode); },
    });
    const projected = options.query ? jmespath.search(result, String(options.query)) : result;
    process.stdout.write(render(projected, String(options.output ?? 'json')) + '\n');
    return 0;
  } catch (error) {
    const known = error instanceof CliError;
    process.stderr.write(JSON.stringify({ error: { code: known ? error.code : 'CLI_ERROR', message: error instanceof Error ? error.message : String(error) } }) + '\n');
    return known ? error.exitCode : 6;
  }
}
