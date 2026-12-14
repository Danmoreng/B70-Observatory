import { QWEN4_XE_SERVE } from '@observatory/contracts';
import { describe, expect, it } from 'vitest';
import { recipeLabel } from '../src/lib/text-recipes';

describe('Qwen4 recipe labels', () => {
  it('displays the EXL3 checkpoint for the existing API alias', () => {
    expect(recipeLabel(QWEN4_XE_SERVE)).toBe('Qwen4-35B-A3B EXL3 4.17');
    expect(recipeLabel(QWEN4_XE_SERVE, true)).toContain('Xe-Serve 0.15.0-rc.2 / MTP K3 · Text');
    expect(recipeLabel(QWEN4_XE_SERVE, true, true)).toContain('MTP K3 · Vision');
    expect(recipeLabel(QWEN4_XE_SERVE, true, true, true)).toContain('DFlash-2 · Vision');
  });

  it('keeps the separate vLLM recipe and unknown model names intact', () => {
    expect(recipeLabel('Qwen4-35B-A3B', true)).toBe('Qwen4-35B-A3B · INT4 / MTP2');
    expect(recipeLabel('unknown')).toBe('unknown');
  });
});
