import { fetchJson, fetchMetadata } from './api-client.mjs';
import { MODEL_CAPABILITIES_URL, MODEL_CATALOG_TTL_MS, MODEL_DETAILS_URL } from './constants.mjs';
import { isModelId, isRecord } from './validation.mjs';

let cachedCatalog;
let expiresAt = 0;
let pending;

export async function getModelCatalog() {
  if (cachedCatalog && Date.now() < expiresAt) return cachedCatalog;
  if (pending) return pending;
  pending = loadCatalog().then((catalog) => {
    cachedCatalog = catalog;
    expiresAt = Date.now() + MODEL_CATALOG_TTL_MS;
    return catalog;
  }).finally(() => {
    pending = undefined;
  });
  return pending;
}

export function lastCatalog() {
  return cachedCatalog;
}

// a caller who stops waiting gets its own reason back, whatever the read
// does; a read that fails is answered with the last directory read whole
export async function refreshCatalog(signal) {
  const read = getModelCatalog();
  try {
    if (signal) {
      signal.throwIfAborted();
      await Promise.race([read, aborted(signal)]);
    }
    return await read;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (cachedCatalog) return cachedCatalog;
    throw error;
  }
}

function aborted(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

export async function findCatalogModel(id, signal) {
  const catalog = cachedCatalog ?? await refreshCatalog(signal);
  return catalog.models.find((model) => model.id === id);
}

function variablePricings(endpoint) {
  const raw = endpoint.variable_pricings;
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function flatPrices(detail) {
  return {
    prompt: detail.pricing_prompt,
    completion: detail.pricing_completion,
    cache_read: detail.pricing_input_cache_read,
    cache_write: detail.pricing_input_cache_write,
  };
}

function endpointDiscount(endpoint) {
  const discount = Number(endpoint.pricing_discount);
  return Number.isFinite(discount) && discount > 0 && discount <= 1 ? discount : 1;
}

// each endpoint's records with that endpoint's own discount, so a rate is
// taken down by its own endpoint's and no other's
function endpointPricings(endpoints) {
  return endpoints.filter(isRecord).flatMap((endpoint) =>
    variablePricings(endpoint).map((records) => [records, endpointDiscount(endpoint)])
  );
}

async function loadCatalog() {
  const [catalog, details, capabilities] = await Promise.all([
    fetchMetadata('models'),
    fetchJson(MODEL_DETAILS_URL),
    fetchJson(MODEL_CAPABILITIES_URL).catch(() => ({})),
  ]);
  if (!Array.isArray(catalog.data) || !Array.isArray(details.data)) {
    throw new Error('ZenMux model directory is missing its data array');
  }
  const models = new Map(catalog.data.filter(isRecord).map((model) => [model.id, model]));
  for (const detail of details.data) {
    if (!isRecord(detail) || !isModelId(detail.slug)) continue;
    const model = models.get(detail.slug);
    const endpoints = Array.isArray(detail.endpoints) ? detail.endpoints : [];
    models.set(detail.slug, {
      id: detail.slug,
      display_name: detail.name,
      input_modalities: detail.input_modalities,
      output_modalities: detail.output_modalities,
      context_length: detail.context_length,
      max_tokens: detail.max_completion_tokens,
      capabilities: { reasoning: detail.supports_reasoning > 0 },
      ...model,
      supported_apis: endpoints.flatMap((endpoint) =>
        isRecord(endpoint) ? endpoint.suitable_api?.split(',') ?? [] : []
      ),
      flat_prices: flatPrices(detail),
      variable_pricings: endpoints.flatMap((endpoint) =>
        isRecord(endpoint) ? variablePricings(endpoint) : []
      ),
      endpoint_pricings: endpointPricings(endpoints),
    });
  }
  return { models: [...models.values()], capabilities };
}
