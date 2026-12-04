import { isRecord } from './validation.mjs';

// ZenMux's prices, as magpie takes a model's price and as a video model's
// tag says what it costs. Magpie's plugin price is one rate per million
// tokens for the whole of a model's use (plugin.Cost), so a price that
// varies with the size of the request or the kind of token it produces has
// no place in it: such a model is left unpriced rather than priced at one
// of its rates. A video is billed by the second or by the million video
// tokens, which is no token price at all, so it says what it costs in its
// tag and keeps no cost.

const USD = 'USD';
const PER_MILLION_TOKENS = 'perMTokens';
// The fee items a video is billed under, the video alone before the one
// with its audio, which some models bill as one.
const VIDEO_FEES = ['video', 'audio_and_video'];
// The fee item a picture a model draws is billed under, where it is
// billed by the token rather than by the picture.
const IMAGE_OUTPUT_FEE = 'image_output';

// uniformPrice is the price per million tokens rows hold, when every row
// holds the same one with no condition on it: what a model's whole use is
// billed at. undefined for a price that varies with the request, or none.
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

// flatPrice is a price the model list gives as a plain number (the
// frontend's pricing_prompt and its like), where /models has none. A "0"
// there says the model list has no price for that kind, not that it is
// free: the frontend writes 0 for every kind it has no price of.
function flatPrice(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

// cacheWritePrice is what a cache write costs, where it costs the same
// however long the cache is kept. undefined where it differs by that, or
// is not given: magpie's plugin price has one rate for a cache write, and
// counts a 1-hour write at the 5-minute rate.
function cacheWritePrice(pricings) {
  const plain = uniformPrice(pricings?.input_cache_write);
  if (plain !== undefined) return plain;
  const short = uniformPrice(pricings?.input_cache_write_5_min);
  const long = uniformPrice(pricings?.input_cache_write_1_h);
  if (short !== undefined && long !== undefined) return short === long ? short : undefined;
  // only one length is listed, and magpie's one rate is what it costs
  return short ?? long;
}

// modelCost is a model's price as magpie takes it (plugin.Cost), or
// undefined where ZenMux's price for it has no single rate. A model billed
// for its prompt alone (a decision model) has an output price of 0, which
// magpie reads as none. Every fee ZenMux lists is read: one that varies,
// or that prices a kind of token magpie's price has no field for, leaves
// the whole model unpriced rather than priced at one of its rates, which
// magpie would then bill every call at.
export function modelCost(pricings, flat, variable) {
  if (!representable(pricings, variable)) return undefined;
  const cost = { input: 0, output: 0, cache: {} };
  let priced = false;
  // /models names the prompt price "prompt"; the frontend's flat prices
  // name it the same way, which modelCost reads as the input price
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

// representable is whether every fee ZenMux lists for a model is one
// magpie's price can hold: a single USD rate per million tokens, with no
// condition on it, and nothing billed for a kind of token magpie counts
// inside one of its three numbers at another rate. A fee listed another
// way (by the picture, by the pixel, at more than one rate) is one it
// cannot hold, so the model is left unpriced rather than billed at part of
// its price.
function representable(pricings, variable) {
  const tokenFees = [
    'prompt',
    'completion',
    'input_cache_read',
    'input_cache_write',
    'input_cache_write_5_min',
    'input_cache_write_1_h',
  ];
  for (const fee of tokenFees) {
    const rows = pricings?.[fee];
    if (rows === undefined) continue;
    if (uniformPrice(rows) === undefined) return false;
  }
  // a cache write listed at two lengths is two rates, which magpie's one
  // cache write price cannot hold
  const short = uniformPrice(pricings?.input_cache_write_5_min);
  const long = uniformPrice(pricings?.input_cache_write_1_h);
  if (short !== undefined && long !== undefined && short !== long) return false;
  // the frontend's own fees for what a model takes or gives besides text:
  // a picture or a video is billed apart from the tokens, so a rate for it
  // would be applied to tokens it has nothing to do with
  return !mediaFee(variable);
}

// mediaFee is whether the frontend lists a fee for anything a model takes
// or gives besides text tokens, at a rate above zero.
function mediaFee(variable) {
  const media = [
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
  for (const item of variable ?? []) {
    if (!isRecord(item) || !media.includes(item.feeItemCode)) continue;
    for (const record of item.feeRecords ?? []) {
      if (isRecord(record) && Number(record.feeRate) > 0) return true;
    }
  }
  return false;
}

// videoRates are what a video costs in each unit it is billed in: the
// rates /models lists for it, which are what is charged now, else each
// endpoint's own records taken down by that endpoint's discount, which
// are its prices before it. Rates in different units are kept apart, so a
// range never mixes them.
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
  // each endpoint's records are its own prices before that endpoint's
  // discount, so each is taken down by its own and none by another's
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

// trimPrice is a price as its fewest digits: four decimals under a dollar,
// where a video's rate is small, two above it.
function trimPrice(value) {
  return String(Number(value.toFixed(value >= 1 ? 2 : 4)));
}

// videoTag is what a video model costs, in the few words magpie draws
// beside its name (m.tag, 16 characters): "$0.063-0.094/s" for a model
// billed by the second, "$2.57-10.53/M" for one billed by the million
// video tokens. undefined where ZenMux gives no price, gives it in a unit
// that isn't one of these, or gives it in more than one unit, which a
// single range can't say.
export function videoTag(pricings, endpointPricings) {
  const byUnit = videoRates(pricings, endpointPricings);
  if (byUnit.size !== 1) return undefined;
  const [[unit, rates]] = [...byUnit];
  // /models names the unit perMTokens and perSecond; the frontend's own
  // records name the same two millionTokens and seconds
  const per = unit === PER_MILLION_TOKENS || unit === 'millionTokens'
    ? '/M'
    : (unit === 'perSecond' || unit === 'seconds' ? '/s' : undefined);
  if (!per) return undefined;
  const low = trimPrice(Math.min(...rates));
  const high = trimPrice(Math.max(...rates));
  return `$${low}${high === low ? '' : `-${high}`}${per}`;
}
