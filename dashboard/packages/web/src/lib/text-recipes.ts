import { QWEN4_XE_SERVE, TextRecipeSchema, type TextRecipe } from '@observatory/contracts';

const xeServeLabel = 'Xe-Serve 0.15.0-rc.2';
const xeServeModel = 'Qwen4-35B-A3B EXL3 4.17';

const recipes: Record<TextRecipe, [string, string]> = {
  'Qwen3.8-27B': ['Qwen3.8-27B', 'EXL3 / MTP'],
  'inkling2-mini-exl3-b70': ['Inkling 2 Mini', 'EXL3 / DSpark'],
  'Qwen4-35B-A3B': ['Qwen4-35B-A3B', 'INT4 / MTP2'],
  [QWEN4_XE_SERVE]: [xeServeModel, `${xeServeLabel} / MTP K3 · Text`],
};

export function recipeLabel(
  model?: string,
  details = false,
  xeServeVision = false,
  xeServeDflash = false
) {
  if (!details && (!model || model === 'Qwen3.8-27B')) return 'Qwen 27B';
  const id = TextRecipeSchema.safeParse(model);
  if (!id.success) return model ?? 'Text';
  if (details && id.data === QWEN4_XE_SERVE && xeServeDflash)
    return `${xeServeModel} · ${xeServeLabel} / DFlash-2 · ${xeServeVision ? 'Vision' : 'Text'}`;
  if (details && id.data === QWEN4_XE_SERVE && xeServeVision)
    return `${xeServeModel} · ${xeServeLabel} / MTP K3 · Vision`;
  return details ? recipes[id.data].join(' · ') : recipes[id.data][0];
}
