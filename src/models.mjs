import { isDecisionModel } from './decisions.mjs';
import { getModelCapabilities, getReasoningVariants } from './model-capabilities.mjs';
import { modelCost, videoTag } from './pricing.mjs';
import { getModelApi } from './request-routing.mjs';
import { isModelId, isRecord } from './validation.mjs';

const INPUT_MODALITIES = ['text', 'image', 'audio', 'video', 'file'];

// pricedModalities are the kinds of output a model is priced for through
// magpie's per-token cost; a video is priced by the second, which has no
// place in it, and says so in its tag.
const OUTPUT_MODALITIES = ['text', 'image', 'video'];

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function mapModel(model, api, planKind, capabilities) {
  const known = getModelCapabilities(model.id, capabilities);
  const reasoning = model.capabilities?.reasoning === true;
  const imageOutput = model.output_modalities.includes('image');
  const videoOutput = model.output_modalities.includes('video');
  const decision = isDecisionModel(model);
  const modalities = Array.isArray(model.input_modalities) ? model.input_modalities : ['text'];
  const input = Object.fromEntries(
    INPUT_MODALITIES.map((name) => [name, modalities.includes(name)]),
  );
  const context = positiveInteger(model.context_length, 32768);
  const output = Math.min(positiveInteger(model.max_tokens, 4096), context);
  const result = {
    id: model.id,
    name: typeof model.display_name === 'string' && model.display_name.trim()
      ? model.display_name
      : model.id,
    api,
    capabilities: {
      reasoning,
      toolcall: imageOutput || videoOutput || decision
        ? false
        : (model.capabilities?.tool_call ?? known?.tool_call) !== false,
      attachment: Boolean(input.image || input.file),
      input,
    },
    limit: { context, output },
    variants: reasoning ? getReasoningVariants(known) : {},
  };
  if (decision) {
    // magpie asks a decision model on System One and keeps it out of every
    // agent's chat list; what it gives is left unsaid, so magpie lists it
    // whole rather than dropping it as a model that gives no chat
    result.decides = true;
  } else {
    result.capabilities.output = {
      text: model.output_modalities.includes('text'),
      image: imageOutput,
      video: videoOutput,
    };
  }
  // Pay As You Go is billed in dollars, so its prices are shown: a video
  // in its tag, every other model in its cost. Builder Plan is billed in
  // Flows, and lists no price at all.
  if (planKind === 'payg') {
    if (videoOutput) {
      // a video is billed by the second or by the million video tokens,
      // which magpie's per-token cost has no place for: it says what it
      // costs in its tag and is left unpriced
      const tag = videoTag(model.pricings, model.variable_pricings, model.discounts);
      if (tag) result.tag = tag;
    } else {
      const cost = modelCost(model.pricings, model.flat_prices, model.variable_pricings);
      if (cost) result.cost = cost;
    }
  }
  return result;
}

export function mapModelCatalog(data, planKind, allowlist, capabilities) {
  const allowedModels = allowlist === undefined ? null : new Set(allowlist);
  const models = {};
  let validModelCount = 0;
  for (const model of data) {
    if (
      !isRecord(model) || !isModelId(model.id)
      || !Array.isArray(model.output_modalities)
    ) continue;
    validModelCount++;
    if (
      !model.output_modalities.some((kind) =>
        OUTPUT_MODALITIES.includes(kind) || kind === 'decisions'
      )
    ) continue;
    if (allowedModels && !allowedModels.has(model.id)) continue;
    const api = getModelApi(model);
    if (api) models[model.id] = mapModel(model, api, planKind, capabilities);
  }
  if (data.length > 0 && validModelCount === 0) {
    throw new Error('ZenMux model directory contains no valid model records');
  }
  return models;
}
