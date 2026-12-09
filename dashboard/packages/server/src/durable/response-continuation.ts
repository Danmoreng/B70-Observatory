import { createHash } from 'node:crypto';
import type { Context, Model, StreamOptions } from '@earendil-works/pi-ai';
import { createModelImageEncoder, isScreenshotTool } from './model-images.js';

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function fingerprint(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(value) ?? '')
    .digest('base64url');
}

function argumentsValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const record = object(value);
  return record
    ? Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, canonical(record[key])])
      )
    : value;
}

/** Pi may change item metadata when replaying a response. Compare the fields xe-serve renders. */
function outputFingerprint(item: unknown) {
  const record = object(item);
  switch (record?.type) {
    case 'message':
      return fingerprint([record.type, record.role, record.content]);
    case 'reasoning':
      return fingerprint([record.type, record.summary ?? [], record.content ?? []]);
    case 'function_call':
      return fingerprint([
        record.type,
        record.call_id,
        record.name,
        canonical(argumentsValue(record.arguments)),
      ]);
    case 'custom_tool_call':
      return fingerprint([record.type, record.call_id, record.name, record.input]);
    default:
      return fingerprint(item);
  }
}

type Checkpoint = { id: string; input: string[]; output: string[] };

export function createResponseContinuation() {
  const checkpoints = new Map<string, Checkpoint>();
  const encode = createModelImageEncoder();

  return function withContinuation<T extends StreamOptions>(context: Context, options: T): T {
    const sessionId =
      options.cacheRetention === 'none' || options.disableContinuation
        ? undefined
        : options.sessionId;
    const checkpoint = sessionId ? checkpoints.get(sessionId) : undefined;
    const lastAssistant = context.messages
      .slice()
      .reverse()
      .find(
        (message) =>
          message.role === 'assistant' && !['error', 'aborted'].includes(message.stopReason)
      );
    let payload: JsonObject | undefined;
    let input: unknown[] = [];
    let hashes: string[] = [];
    let previousId: string | undefined;
    let awaitingFallback = false;
    const screenshotCalls = new Set(
      context.messages.flatMap((message) =>
        message.role === 'toolResult' && isScreenshotTool(message.toolName)
          ? [message.toolCallId.split('|', 1)[0]]
          : []
      )
    );

    async function prepare(offset: number) {
      const items: unknown[] = [];
      for (const raw of input.slice(offset)) {
        options.signal?.throwIfAborted();
        const item = object(raw);
        const result =
          item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output';
        const field = result ? 'output' : 'content';
        const parts = item?.[field];
        if (!item || !Array.isArray(parts)) {
          items.push(raw);
          continue;
        }
        const screenshot = result && screenshotCalls.has(String(item.call_id));
        const content = [];
        for (const rawPart of parts) {
          const part = object(rawPart);
          const match =
            part?.type === 'input_image' && typeof part.image_url === 'string'
              ? /^data:(image\/(?:png|webp));base64,/.exec(part.image_url)
              : null;
          if (!match) {
            content.push(rawPart);
            continue;
          }
          const image = await encode(
            {
              type: 'image',
              mimeType: match[1]!,
              data: (part!.image_url as string).slice(match[0].length),
            },
            screenshot,
            true
          );
          content.push({ ...part, image_url: `data:${image.mimeType};base64,${image.data}` });
        }
        items.push({ ...item, [field]: content });
      }
      options.signal?.throwIfAborted();
      return items;
    }

    return {
      ...options,
      async onPayload(original: unknown, model: Model<string>) {
        const requested = (await options.onPayload?.(original, model)) ?? original;
        const value = object(requested);
        if (!value || !Array.isArray(value.input)) return requested;
        const { previous_response_id: _previous, ...fields } = value;
        payload = {
          ...fields,
          store: Boolean(sessionId),
          // xe-serve clamps this against the real tokenized prompt, including any stored prefix.
          max_output_tokens: options.maxTokens ?? model.maxTokens,
          chat_template_kwargs: {
            ...object(fields.chat_template_kwargs),
            preserve_thinking: true,
          },
        };
        input = value.input;
        let offset = 0;
        if (sessionId) hashes = input.map(fingerprint);
        if (
          checkpoint &&
          lastAssistant?.role === 'assistant' &&
          lastAssistant.responseId === checkpoint.id
        ) {
          const length = checkpoint.input.length + checkpoint.output.length;
          if (
            input.length >= length &&
            checkpoint.input.every((hash, index) => hash === hashes[index]) &&
            checkpoint.output.every(
              (hash, index) => hash === outputFingerprint(input[checkpoint.input.length + index])
            )
          ) {
            previousId = checkpoint.id;
            offset = length;
            awaitingFallback = true;
          }
        }
        return {
          ...payload,
          input: await prepare(offset),
          ...(previousId ? { previous_response_id: previousId } : {}),
        };
      },
      async fetch(resource, init) {
        const send = options.fetch ?? globalThis.fetch;
        const response = await send(resource, init);
        if (!awaitingFallback || response.status !== 404 || !payload) return response;
        const error = object(
          object(
            await response
              .clone()
              .json()
              .catch(() => undefined)
          )?.error
        );
        if (error?.code !== 'previous_response_not_found') return response;
        awaitingFallback = false;
        await response.body?.cancel();
        if (sessionId && checkpoints.get(sessionId)?.id === previousId)
          checkpoints.delete(sessionId);
        const headers = new Headers(init?.headers);
        headers.delete('content-length');
        return send(resource, {
          ...init,
          headers,
          body: JSON.stringify({ ...payload, input: await prepare(0) }),
        });
      },
      async onProviderStreamEvent(event, model) {
        await options.onProviderStreamEvent?.(event, model);
        const record = object(event);
        const response = object(record?.response);
        if (
          sessionId &&
          record?.type === 'response.completed' &&
          typeof response?.id === 'string' &&
          response.store === true &&
          Array.isArray(response.output) &&
          !options.signal?.aborted
        ) {
          checkpoints.delete(sessionId);
          checkpoints.set(sessionId, {
            id: response.id,
            input: hashes,
            output: response.output.map(outputFingerprint),
          });
          if (checkpoints.size > 32) checkpoints.delete(checkpoints.keys().next().value!);
        }
      },
    };
  };
}
