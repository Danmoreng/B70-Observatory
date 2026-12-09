import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QWEN4_XE_SERVE } from '@observatory/contracts';
import { expect, it, vi } from 'vitest';
import { createLocalModels } from '../../src/durable/model.js';
import type { RunnerConfig } from '../../src/runner/config.js';

type RequestBody = { input: unknown[]; previous_response_id?: string; store?: boolean };
type Item = { type: string; id: string; [key: string]: unknown };

it('sends only new tool results and falls back to the full image history when the engine loses its response', async () => {
  const profileRoot = await mkdtemp(join(tmpdir(), 'b70-responses-profile-'));
  const requests: RequestBody[] = [];
  const send = (type: string, value: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
  const backend = createServer(async (req, reply) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data) as RequestBody;
    requests.push(body);
    if (req.url !== '/v1/responses') {
      reply.writeHead(500).end();
      return;
    }
    if (body.previous_response_id === 'resp_2') {
      reply.writeHead(404, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ error: { code: 'previous_response_not_found' } }));
      return;
    }

    const id = `resp_${requests.length}`;
    const call = {
      type: 'function_call',
      id: 'fc_test',
      call_id: 'call_test',
      name: 'browser_screenshot',
      arguments: '{}',
      status: 'completed',
    };
    const content = [{ type: 'output_text', text: 'Looks good.', annotations: [] }];
    const message = {
      type: 'message',
      id: `msg_${requests.length}`,
      role: 'assistant',
      status: 'completed',
      content,
    };
    const item: Item = requests.length === 1 ? call : message;
    const stream =
      send('response.created', { response: { id, status: 'in_progress' } }) +
      send('response.output_item.added', { output_index: 0, item }) +
      (item.type === 'message'
        ? send('response.content_part.added', {
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          }) +
          send('response.output_text.delta', {
            output_index: 0,
            content_index: 0,
            delta: 'Looks good.',
          })
        : '') +
      send('response.output_item.done', { output_index: 0, item }) +
      send('response.completed', {
        response: {
          id,
          status: 'completed',
          store: body.store,
          output: [item],
          usage: {
            input_tokens: 300,
            output_tokens: 8,
            total_tokens: 308,
            input_tokens_details: { cached_tokens: 200 },
          },
          timings: { prompt_n: 300, prompt_ms: 30, vision_encode_ms: 10 },
        },
      });
    reply.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  try {
    const address = backend.address();
    if (!address || typeof address === 'string') throw new Error('Backend is unavailable');
    await writeFile(
      join(profileRoot, 'models.json'),
      JSON.stringify({
        providers: {
          local: {
            models: [
              {
                id: QWEN4_XE_SERVE,
                contextWindow: 327680,
                maxTokens: 16384,
                input: ['text', 'image'],
                responsesContinuation: true,
              },
            ],
          },
        },
      })
    );
    const telemetry = vi.fn();
    const models = await createLocalModels(
      {
        profileRoot,
        provider: 'local',
        model: QWEN4_XE_SERVE,
        gatewayUrl: `http://127.0.0.1:${address.port}`,
      } as RunnerConfig,
      telemetry
    );
    const model = models.getModel('local', QWEN4_XE_SERVE)!;
    const options = { sessionId: 'continued-task', maxRetries: 0 };
    const oldImage = { type: 'image' as const, mimeType: 'image/jpeg', data: 'YWJj' };
    const initial = {
      role: 'user' as const,
      timestamp: Date.now(),
      content: [
        { type: 'text' as const, text: 'Inspect the existing app.' },
        ...Array(34).fill(oldImage),
      ],
    };
    const first = await models.completeSimple(model, { messages: [initial] }, options);
    expect(first.stopReason, first.errorMessage).toBe('toolUse');
    const call = first.content.find((part) => part.type === 'toolCall')!;
    const result = {
      role: 'toolResult' as const,
      toolCallId: call.id,
      toolName: call.name,
      timestamp: Date.now(),
      isError: false,
      content: [{ ...oldImage, data: 'ZGVm' }],
    };
    const history = [initial, first, result];
    const second = await models.completeSimple(model, { messages: history }, options);
    expect(second.stopReason, second.errorMessage).toBe('stop');
    expect(requests[0]?.store).toBe(true);
    expect(JSON.stringify(requests[0]).match(/;base64,YWJj/g)).toHaveLength(34);
    expect(requests[1]).toMatchObject({
      previous_response_id: 'resp_1',
      input: [{ type: 'function_call_output', call_id: 'call_test' }],
    });
    expect(JSON.stringify(requests[1])).toContain(';base64,ZGVm');
    expect(JSON.stringify(requests[1])).not.toContain(';base64,YWJj');
    expect(telemetry.mock.calls[1]?.[0]).toMatchObject({
      outcome: 'completed',
      visionEncodeMs: 10,
      usage: { cachedInputTokens: 200 },
    });

    const followup = { role: 'user' as const, content: 'Continue.', timestamp: Date.now() };
    const third = await models.completeSimple(
      model,
      { messages: [...history, second, followup] },
      options
    );
    expect(third.stopReason, third.errorMessage).toBe('stop');
    expect(requests).toHaveLength(4);
    expect(requests[2]).toMatchObject({
      previous_response_id: 'resp_2',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }],
    });
    expect(requests[3]?.previous_response_id).toBeUndefined();
    expect(JSON.stringify(requests[3]).match(/;base64,YWJj/g)).toHaveLength(34);
    expect(JSON.stringify(requests[3])).toContain(';base64,ZGVm');
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await rm(profileRoot, { recursive: true, force: true });
  }
});
