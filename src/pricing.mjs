import { isRecord } from './validation.mjs';

// Magpie's plugin price is one rate per million tokens for the whole of a
// model's use, so a price that varies with the request, or bills a kind of
// token at another rate, is left out: magpie would bill every call at it.
const USD = 'USD';
const PER_MILLION_TOKENS = 'perMTokens';
const VIDEO_FEES = ['video', 'audio_and_video'];
const MEDIA_FEES = [
  'image',
  'image_input',
  'image_output',
  'image_input_cache',
  'audio',
  'audio_input',
  'audio_cache_read',
  'video',
  'audio_and_video',
  'request',
];

function uniformPrice(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  let price;
  for (const row of rows) {
    if (!isRecord(row) || row.currency !== USD || row.unit !== PER_MILLION_TOKENS) return undefined;
    if (row.conditions !== undefined && row.conditions !== null) {
      if (!isRecord(row.conditions) || Object.keys(row.conditions).length > 0) return undefined;
    }
    const value = Number(row.value);
    if (!Number.isFinite(value) || value < 0) return undefined;
    if (price === undefined) price = value;
    else if (value !== price) return undefined;
  }
  return price;
}

// the frontend writes 0 for every kind it has no price of
function flatPrice(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

function cacheWritePrice(pricings) {
  const plain = uniformPrice(pricings?.input_cache_write);
  if (plain !== undefined) return plain;
  const short = uniformPrice(pricings?.input_cache_write_5_min);
  const long = uniformPrice(pricings?.input_cache_write_1_h);
  if (short !== undefined && long !== undefined) return short === long ? short : undefined;
  return short ?? long;
}

function mediaFee(variable) {
  for (const item of variable ?? []) {
    if (!isRecord(item) || !MEDIA_FEES.includes(item.feeItemCode)) continue;
    for (const record of item.feeRecords ?? []) {
      if (isRecord(record) && Number(record.feeRate) > 0) return true;
    }
  }
  return false;
}

function representable(pricings, variable) {
  for (
    const fee of [
      'prompt',
      'completion',
      'input_cache_read',
      'input_cache_write',
      'input_cache_write_5_min',
      'input_cache_write_1_h',
    ]
  ) {
    const rows = pricings?.[fee];
    if (rows === undefined) continue;
    if (uniformPrice(rows) === undefined) return false;
  }
  const short = uniformPrice(pricings?.input_cache_write_5_min);
  const long = uniformPrice(pricings?.input_cache_write_1_h);
  if (short !== undefined && long !== undefined && short !== long) return false;
  return !mediaFee(variable);
}

export function modelCost(pricings, flat, variable) {
  if (!representable(pricings, variable)) return undefined;
  const cost = { input: 0, output: 0, cache: {} };
  let priced = false;
  for (const [key, field] of [['prompt', 'input'], ['completion', 'output']]) {
    const rows = pricings?.[key];
    const rate = rows !== undefined ? uniformPrice(rows) : flatPrice(flat?.[key]);
    if (rate === undefined) continue;
    cost[field] = rate;
    priced = true;
  }
  if (!priced) return undefined;
  const read = uniformPrice(pricings?.input_cache_read) ?? flatPrice(flat?.cache_read);
  if (read !== undefined && read > 0) cost.cache.read = read;
  const write = cacheWritePrice(pricings) ?? flatPrice(flat?.cache_write);
  if (write !== undefined && write > 0) cost.cache.write = write;
  return cost;
}

function videoRates(pricings, endpointPricings) {
  const byUnit = new Map();
  const take = (value, unit) => {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0 || typeof unit !== 'string' || unit === '') return;
    const rates = byUnit.get(unit) ?? [];
    rates.push(rate);
    byUnit.set(unit, rates);
  };
  for (const fee of VIDEO_FEES) {
    for (const row of pricings?.[fee] ?? []) {
      if (isRecord(row) && row.currency === USD) take(row.value, row.unit);
    }
  }
  if (byUnit.size > 0) return byUnit;
  // an endpoint's records are its prices before that endpoint's discount
  for (const [records, discount] of endpointPricings ?? []) {
    if (!isRecord(records) || !VIDEO_FEES.includes(records.feeItemCode)) continue;
    const factor = Number.isFinite(discount) && discount > 0 && discount <= 1 ? discount : 1;
    for (const record of records.feeRecords ?? []) {
      if (!isRecord(record)) continue;
      const charge = (record.components ?? []).find((part) =>
        isRecord(part) && part.code === 'chargeUnit'
      );
      if (!isRecord(charge)) continue;
      take(Number(record.feeRate) * factor, charge.value);
    }
  }
  return byUnit;
}

function trimPrice(value) {
  return String(Number(value.toFixed(value >= 1 ? 2 : 4)));
}

// a tag is 16 characters, so a price in more than one unit gets none
export function videoTag(pricings, endpointPricings) {
  const byUnit = videoRates(pricings, endpointPricings);
  if (byUnit.size !== 1) return undefined;
  const [[unit, rates]] = [...byUnit];
  const per = unit === PER_MILLION_TOKENS || unit === 'millionTokens'
    ? '/M'
    : (unit === 'perSecond' || unit === 'seconds' ? '/s' : undefined);
  if (!per) return undefined;
  const low = trimPrice(Math.min(...rates));
  const high = trimPrice(Math.max(...rates));
  return `$${low}${high === low ? '' : `-${high}`}${per}`;
}
