import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/modules/i18n';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';

describe('ToolRenderer unmapped tool summaries', () => {
  it('summarizes codemode calls using the code parameter instead of bare key names', () => {
    render(
      <ToolRenderer
        toolName="codemode"
        toolInput={{ code: 'const res = await mcp.search(); return res;' }}
        toolResult={{ content: 'ok' }}
        toolId="tool-code-1"
        mode="input"
      />,
    );

    expect(screen.getByText('const res = await mcp.search(); return res;')).toBeTruthy();
  });

  it('summarizes read_mcp_resource calls using the uri parameter instead of bare key names', () => {
    render(
      <ToolRenderer
        toolName="read_mcp_resource"
        toolInput={{ uri: 'docs://architecture/overview.md', server: 'internal' }}
        toolResult={{ content: '# Overview' }}
        toolId="tool-uri-1"
        mode="input"
      />,
    );

    expect(screen.getByText('docs://architecture/overview.md')).toBeTruthy();
  });
});
