import { isQwen4TextRecipe } from '@observatory/contracts';

/**
 * Qwen's serving profile accepts low, medium and xhigh. Map the client spelling
 * high to xhigh across the native inference APIs. Other settings are left to
 * upstream validation. Preserve the original bytes when no translation occurs.
 */
export function normalizeReasoningEffort(body: Record<string, unknown>, raw: Buffer): Buffer {
  if (body.model === 'inkling2-mini-exl3-b70') return raw;
  const qwen4 = isQwen4TextRecipe(body.model);
  const effortMap: Record<string, string> = qwen4
    ? { medium: 'high', minimal: 'low', max: 'xhigh' }
    : { high: 'xhigh' };
  let changed = false;
  // The HTTP protocol calls disabled thinking "none". The Qwen4 template
  // calls it "off"; passing "off" in the top-level HTTP field fails validation.
  if (qwen4 && body.reasoning_effort === 'none' && Array.isArray(body.messages)) {
    const kwargs = body.chat_template_kwargs ?? {};
    if (typeof kwargs === 'object' && !Array.isArray(kwargs)) {
      body.chat_template_kwargs = { ...kwargs, enable_thinking: false, reasoning_effort: 'off' };
      delete body.reasoning_effort;
      changed = true;
    }
  }
  const map = (object: Record<string, unknown>, key: string): void => {
    const effort = object[key];
    const mapped =
      typeof effort === 'string' && Object.hasOwn(effortMap, effort) ? effortMap[effort] : effort;
    if (mapped !== effort) {
      object[key] = mapped;
      changed = true;
    }
  };
  map(body, 'reasoning_effort'); // Chat Completions
  for (const [container, key] of [
    ['reasoning', 'effort'], // Responses
    ['output_config', 'effort'], // Anthropic Messages / Claude Code
    ['chat_template_kwargs', 'reasoning_effort'], // Explicit template override
  ] as const) {
    const value = body[container];
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      map(value as Record<string, unknown>, key);
    }
  }
  return changed ? Buffer.from(JSON.stringify(body)) : raw;
}
