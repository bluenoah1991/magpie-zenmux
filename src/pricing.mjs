import { isRecord } from './validation.mjs';

// ZenMux's prices, as magpie takes a model's price and as a video model's
// tag says what it costs. Magpie's plugin price is per million tokens
// (plugin.Cost), so a per-second video price has no place in it: a video
// model says its price in its tag instead, and keeps no cost.

const USD = 'USD';
const PER_MILLION_TOKENS = 'perMTokens';
// The fee items a video is billed under, the video alone before the one
// with its audio, which some models bill as one.
const VIDEO_FEES = ['video', 'audio_and_video'];

// tokenPrice is the price per million tokens rows hold: the one they all
// hold where they are the same price with no condition on it, else the
// base rate of a tiered price — the row whose condition asks for the
// fewest prompt tokens, which is what a small request is billed at.
function tokenPrice(rows) {
  if (!Array.isArray(rows)) return undefined;
  let price;
  let asked = Infinity;
  for (const row of rows) {
    if (!isRecord(row) || row.currency !== USD || row.unit !== PER_MILLION_TOKENS) continue;
    const value = Number(row.value);
    if (!Number.isFinite(value) || value < 0) continue;
    const at = promptTokensOf(row.conditions);
    if (at < asked) {
      price = value;
      asked = at;
    }
  }
  return price;
}

// promptTokensOf is the prompt size a price row's condition starts at, 0
// for a row that has none.
function promptTokensOf(conditions) {
  if (!isRecord(conditions) || !isRecord(conditions.prompt_tokens)) return 0;
  const at = Number(conditions.prompt_tokens.gte ?? conditions.prompt_tokens.gt);
  return Number.isFinite(at) ? at : 0;
}

// flatPrice is a price the model list gives as a plain number (the
// frontend's pricing_prompt and its like), where /models has none. A "0"
// there says the model list has no price for that kind, not that it is
// free: the frontend writes 0 for every kind it has no price of.
function flatPrice(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

// cacheWritePrice is what a cache write costs: the plain one, else the
// 5-minute and the 1-hour rate, the least of those.
function cacheWritePrice(pricings) {
  const plain = tokenPrice(pricings?.input_cache_write);
  if (plain !== undefined) return plain;
  const rates = [pricings?.input_cache_write_5_min, pricings?.input_cache_write_1_h]
    .map(tokenPrice)
    .filter((rate) => rate !== undefined);
  return rates.length > 0 ? Math.min(...rates) : undefined;
}

// modelCost is a model's price as magpie takes it (plugin.Cost), or
// undefined where ZenMux gives none. A model billed for its prompt alone
// (a decision model, some image models) has an output price of 0, which
// magpie reads as none.
export function modelCost(pricings, flat) {
  const input = tokenPrice(pricings?.prompt) ?? flatPrice(flat?.prompt);
  const output = tokenPrice(pricings?.completion) ?? flatPrice(flat?.completion);
  if (input === undefined && output === undefined) return undefined;
  const cost = { input: input ?? 0, output: output ?? 0, cache: {} };
  const read = tokenPrice(pricings?.input_cache_read) ?? flatPrice(flat?.cache_read);
  if (read !== undefined && read > 0) cost.cache.read = read;
  const write = cacheWritePrice(pricings) ?? flatPrice(flat?.cache_write);
  if (write !== undefined && write > 0) cost.cache.write = write;
  return cost;
}

// videoRates are what a video costs: every rate its fee items hold, and
// the unit they are in. /models lists them under the fee item; the
// frontend's variable pricings hold them as records with a charge unit.
function videoRates(pricings, variable) {
  const rates = [];
  let unit;
  const take = (value, said) => {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0) return;
    rates.push(rate);
    if (said) unit = said;
  };
  for (const fee of VIDEO_FEES) {
    for (const row of pricings?.[fee] ?? []) {
      if (isRecord(row)) take(row.value, row.unit);
    }
  }
  for (const item of variable ?? []) {
    if (!isRecord(item) || !VIDEO_FEES.includes(item.feeItemCode)) continue;
    for (const record of item.feeRecords ?? []) {
      if (!isRecord(record)) continue;
      const charge = (record.components ?? []).find((part) =>
        isRecord(part) && part.code === 'chargeUnit'
      );
      take(record.feeRate, isRecord(charge) ? charge.value : undefined);
    }
  }
  return { rates, unit };
}

// trimPrice is a price as its fewest digits: four decimals under a dollar,
// where a video's rate is small, two above it.
function trimPrice(value) {
  return String(Number(value.toFixed(value >= 1 ? 2 : 4)));
}

// videoTag is what a video model costs, in the few words magpie draws
// beside its name (m.tag, 16 characters): "$0.063-0.094/s" for a model
// billed by the second, "$2.57-10.53/M" for one billed by the million
// video tokens. undefined where ZenMux gives no price.
export function videoTag(pricings, variable) {
  const { rates, unit } = videoRates(pricings, variable);
  if (rates.length === 0) return undefined;
  const low = trimPrice(Math.min(...rates));
  const high = trimPrice(Math.max(...rates));
  const per = unit === PER_MILLION_TOKENS || unit === 'millionTokens' ? '/M' : '/s';
  return `$${low}${high === low ? '' : `-${high}`}${per}`;
}
