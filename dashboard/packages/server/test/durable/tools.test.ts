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
import { createDashboardTools, trimModelImages } from '../../src/durable/tools.js';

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
  it('bounds model image input without changing the stored conversation or text', () => {
    const messages: Message[] = [];
    for (let index = 0; index < 10; index++) {
      messages.push({
        role: 'user',
        timestamp: index,
        content: [
          { type: 'text', text: 'reference ' + index },
          { type: 'image', mimeType: 'image/png', data: 'user-' + index },
        ],
      });
      messages.push({
        role: 'toolResult',
        timestamp: index,
        toolName: 'browser_open',
        toolCallId: 'call-' + index,
        isError: false,
        content: [{ type: 'image', mimeType: 'image/png', data: 'tool-' + index }],
      });
    }
    const before = JSON.stringify(messages);
    const projection = trimModelImages(messages);
    const images = projection.flatMap((message) =>
      typeof message.content === 'string'
        ? []
        : message.content.filter((block) => block.type === 'image')
    );
    expect(images).toHaveLength(6);
    expect(images.map((block) => (block.type === 'image' ? block.data : ''))).toEqual([
      'user-6',
      'user-7',
      'user-8',
      'tool-8',
      'user-9',
      'tool-9',
    ]);
    const previous = trimModelImages(messages.slice(0, -2));
    const previousTool = previous.find(
      (message) => message.role === 'toolResult' && message.toolCallId === 'call-7'
    );
    expect(
      projection.find((message) => message.role === 'toolResult' && message.toolCallId === 'call-7')
        ?.content
    ).toEqual([{ type: 'text', text: '[Werkzeugbild 8 (browser_open)]' }]);
    expect(previousTool?.content).toContainEqual({
      type: 'image',
      mimeType: 'image/png',
      data: 'tool-7',
    });
    const followup = { role: 'user', content: 'Use the second screenshot', timestamp: 12 } as const;
    expect(trimModelImages([...messages, followup]).at(-1)).toBe(followup);
    const more = { role: 'user', content: 'One more question', timestamp: 13 } as const;
    expect(trimModelImages([...messages, followup, more]).slice(0, -2)).toEqual(projection);
    expect(JSON.stringify(messages)).toBe(before);
    expect(JSON.stringify(projection)).toContain('reference 0');
  });

  it('keeps the provider image frame at the originating tool round after later turns', () => {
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
    const screenshot: ImageContent = { type: 'image', mimeType: 'image/png', data: 'YQ==' };
    const messages: Message[] = [
      { role: 'user', timestamp: 1, content: 'Check the preview' },
      fauxAssistantMessage(fauxToolCall('browser_screenshot', {}, { id: 'shot' }), {
        stopReason: 'toolUse',
      }),
      {
        role: 'toolResult',
        toolName: 'browser_screenshot',
        toolCallId: 'shot',
        timestamp: 2,
        isError: false,
        content: [screenshot],
      },
    ];
    const later = Array.from({ length: 8 }, (_, index) =>
      fauxAssistantMessage(`Continued the analysis, step ${index}`)
    );
    const projected = trimModelImages([...messages, ...later]);
    expect(projected.filter((message) => message.role === 'user')).toHaveLength(1);
    const compat = {} as Parameters<typeof convertMessages>[2];
    const origin = convertMessages(
      model,
      normalizeContext({ messages: trimModelImages(messages) }),
      compat
    );
    const wire = convertMessages(model, normalizeContext({ messages: projected }), compat);
    const tool = wire.findIndex((message) => message.role === 'tool');
    expect(tool).toBeGreaterThan(0);
    expect(wire[tool + 1]).toMatchObject({
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } },
      ],
    });
    expect(wire.slice(0, origin.length)).toEqual(origin);
    expect(JSON.stringify(wire).match(/data:image\/png;base64,YQ==/g)).toHaveLength(1);
  });

  it('preserves the newest two distinct tool pictures with older text references', () => {
    const messages = ['old', 'middle', 'latest', 'latest'].map((data, timestamp): Message => ({
      role: 'toolResult',
      toolName: 'browser_screenshot',
      toolCallId: 'call-' + timestamp,
      timestamp,
      isError: false,
      content: [{ type: 'image', mimeType: 'image/png', data }],
    }));
    const projected = trimModelImages(messages);
    expect(
      projected.map(
        (message) =>
          Array.isArray(message.content) &&
          message.content.flatMap((block) => (block.type === 'image' ? [block.data] : []))
      )
    ).toEqual([[], ['middle'], [], ['latest']]);
    expect(projected[2]?.content).toEqual([
      { type: 'text', text: '[Werkzeugbild 3 (browser_screenshot)]' },
    ]);
  });
});
