/** Pi can clamp a large new turn or compaction to one token using a character estimate. */
export async function qwen4PiBudget(
  body: Record<string, unknown>,
  upstream: string,
  signal: AbortSignal
): Promise<number | undefined> {
  const messages = body.messages;
  if (!Array.isArray(messages)) return;
  const system = messages.find((message) => message?.role === 'system')?.content;
  const summary =
    typeof system === 'string'
      ? system
      : Array.isArray(system)
        ? system.map((part) => part?.text ?? '').join('')
        : '';
  if (
    !(Array.isArray(body.tools) && body.tools.length) &&
    !summary.startsWith('You are a context summarization assistant.')
  )
    return;
  const response = await fetch(new URL('/tokenize', upstream), {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: body.model,
      messages,
      tools: body.tools,
      chat_template_kwargs: body.chat_template_kwargs,
      reasoning_effort: body.reasoning_effort,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const { count, max_model_len } = (await response.json()) as {
    count: number;
    max_model_len: number;
  };
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(max_model_len)) return;
  const remaining = Math.min(16384, max_model_len - count - 4096);
  if (remaining > 1) return remaining;
}
