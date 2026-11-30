import { describe, expect, it } from 'vitest';
import {
  fauxAssistantMessage,
  fauxToolCall,
  type ImageContent,
  type Message,
  type Model,
} from '@earendil-works/pi-ai';
import { convertMessages } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { createDashboardTools } from '../../src/durable/tools.js';

describe('Durable tool boundary', () => {
  it('registers desktop tools only when enabled and never replays desktop effects', () => {
    expect(
      createDashboardTools(false).tools?.some((tool) => tool.name.startsWith('desktop_'))
    ).toBe(false);
    const tools = createDashboardTools(false, true).tools ?? [];
    expect(tools.some((tool) => tool.name === 'desktop_viewer_frame')).toBe(false);
    for (const name of [
      'desktop_start',
      'desktop_launch',
      'desktop_observe',
      'desktop_action',
      'desktop_stop',
    ]) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.executionMode).toBe('sequential');
      expect(tool?.replay).not.toBe('safe');
    }
  });
  it('replays reads while leaving effectful tools and browser operations unsafe', () => {
    const extension = createDashboardTools(true);
    expect(extension.tools?.find((tool) => tool.name === 'read')?.replay).toBe('safe');
    for (const name of ['write', 'edit', 'bash', 'ask_user', 'browser_open', 'browser_action']) {
      const tool = extension.tools?.find((tool) => tool.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.replay, name).not.toBe('safe');
    }
  });
  it('keeps all tool images at their original rounds after later turns', () => {
    expect(createDashboardTools(true).hooks ?? []).toEqual([]);
    const model: Model<'openai-completions'> = {
      id: 'inkling-fixture',
      name: 'Inkling fixture',
      api: 'openai-completions',
      provider: 'local',
      baseUrl: 'http://localhost/v1',
      input: ['text', 'image'],
      contextWindow: 262144,
      maxTokens: 16384,
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const captures = ['YQ==', 'Yg==', 'Yw==', 'Yw==', 'ZA=='];
    const messages: Message[] = captures.flatMap((data, index) => {
      const toolCallId = 'shot-' + index;
      const screenshot: ImageContent = { type: 'image', mimeType: 'image/png', data };
      return [
        {
          role: 'user',
          timestamp: index,
          content: [
            { type: 'text', text: 'Check preview ' + index },
            { type: 'image', mimeType: 'image/png', data: 'cmVm' + index },
          ],
        },
        fauxAssistantMessage(fauxToolCall('browser_screenshot', {}, { id: toolCallId }), {
          stopReason: 'toolUse',
        }),
        {
          role: 'toolResult',
          toolName: 'browser_screenshot',
          toolCallId,
          timestamp: index,
          isError: false,
          content: [{ type: 'text', text: 'Screenshot ' + index }, screenshot],
        },
      ];
    });
    const later = { role: 'user', content: 'Summarize what you found', timestamp: 6 } as const;
    const compat = {} as Parameters<typeof convertMessages>[2];
    const origin = convertMessages(model, normalizeContext({ messages }), compat);
    const wire = convertMessages(
      model,
      normalizeContext({ messages: [...messages, later] }),
      compat
    );
    expect(wire.slice(0, origin.length)).toEqual(origin);
    expect(wire.at(-1)).toMatchObject({ role: 'user', content: later.content });
    for (const [index, data] of captures.entries()) {
      const tool = wire.findIndex(
        (message) => message.role === 'tool' && message.tool_call_id === 'shot-' + index
      );
      expect(tool).toBeGreaterThan(0);
      expect(wire[tool - 2]).toMatchObject({
        role: 'user',
        content: expect.arrayContaining([
          { type: 'image_url', image_url: { url: 'data:image/png;base64,cmVm' + index } },
        ]),
      });
      expect(wire[tool + 1]).toMatchObject({
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } },
        ],
      });
    }
    expect(JSON.stringify(wire).match(/data:image\/png;base64,/g)).toHaveLength(10);
  });
});
