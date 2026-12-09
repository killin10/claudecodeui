import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/modules/i18n';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';

describe('ToolRenderer denial status classification', () => {
  it('marks CloudCLI Pi tool denial responses as Denied', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'rm -rf tmp' }}
        toolResult={{ isError: true, content: 'CloudCLI denied this tool call.' }}
        toolId="tool-pi-1"
        mode="input"
      />,
    );

    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('marks user denied tool use responses with a reason as Denied', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'git push --force' }}
        toolResult={{ isError: true, content: 'User denied tool use: not safe right now' }}
        toolId="tool-pi-2"
        mode="input"
      />,
    );

    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('keeps non-denial tool failures classified as Error', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'false' }}
        toolResult={{ isError: true, content: 'Command exited with code 1' }}
        toolId="tool-err-1"
        mode="input"
      />,
    );

    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.queryByText('Denied')).toBeNull();
  });

  it('marks live failed CloudCLI Pi tool denials as Denied even when toolStatus is failed', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'rm -rf tmp' }}
        toolResult={{ isError: true, content: 'CloudCLI denied this tool call.' }}
        toolStatus="failed"
        toolId="tool-pi-live-1"
        mode="input"
      />,
    );

    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('marks live failed user denied tool calls as Denied even when toolStatus is failed', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'git push --force' }}
        toolResult={{ isError: true, content: 'User denied tool use: blocked in live stream' }}
        toolStatus="failed"
        toolId="tool-pi-live-2"
        mode="input"
      />,
    );

    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('keeps live failed non-denial errors classified as Error', () => {
    render(
      <ToolRenderer
        toolName="Bash"
        toolInput={{ command: 'exit 1' }}
        toolResult={{ isError: true, content: 'Command exited with code 1' }}
        toolStatus="failed"
        toolId="tool-err-live-1"
        mode="input"
      />,
    );

    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.queryByText('Denied')).toBeNull();
  });
});
