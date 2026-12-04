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

// imageOutputPrice is what a model charges for the pictures it draws, per
// million tokens, where it charges by the token at one rate. undefined
// where it charges by the picture or by the pixel, which a token price
// has no place for, or at more than one rate.
function imageOutputPrice(variable) {
  const fee = feeRange(variable, IMAGE_OUTPUT_FEE);
  if (!fee || new Set(fee.rates).size !== 1) return undefined;
  if (fee.unit !== PER_MILLION_TOKENS && fee.unit !== 'millionTokens') return undefined;
  return fee.rates[0];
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
  if (short === undefined || long === undefined || short !== long) return undefined;
  return short;
}

// hasCacheWritePrice is whether ZenMux lists any price for a cache write.
function hasCacheWritePrice(pricings) {
  return [
    pricings?.input_cache_write,
    pricings?.input_cache_write_5_min,
    pricings?.input_cache_write_1_h,
  ].some((rows) => Array.isArray(rows) && rows.length > 0);
}

// modelCost is a model's price as magpie takes it (plugin.Cost), or
// undefined where ZenMux's price for it has no single rate. A model billed
// for its prompt alone (a decision model) has an output price of 0, which
// magpie reads as none; one billed for the pictures it draws, by the
// token, has that as its output price. The frontend's flat prices are only
// read where /models lists no price of that kind at all, never to stand in
// for one that varies. A cache price that varies is left out, and with it
// the whole price: magpie counts a cache write at no price when it has
// none, which would understate what the model costs.
export function modelCost(pricings, flat, variable) {
  const cost = { input: 0, output: 0, cache: {} };
  let priced = false;
  for (const [key, field] of [['prompt', 'input'], ['completion', 'output']]) {
    const rows = pricings?.[key];
    const rate = rows !== undefined ? uniformPrice(rows) : flatPrice(flat?.[field]);
    if (rate === undefined) continue;
    cost[field] = rate;
    priced = true;
  }
  // a model that draws pictures for a token price is billed for them
  // under a fee of its own, which /models doesn't list
  if (pricings?.completion === undefined && cost.output === 0) {
    const drawn = imageOutputPrice(variable);
    if (drawn !== undefined) {
      cost.output = drawn;
      priced = true;
    }
  }
  if (!priced) return undefined;
  // a cache write priced two ways has no one rate for magpie to count it
  // at, and magpie counts one it has no price for at nothing, which would
  // understate the model: such a model is left unpriced
  if (hasCacheWritePrice(pricings) && cacheWritePrice(pricings) === undefined) return undefined;
  const read = uniformPrice(pricings?.input_cache_read) ?? flatPrice(flat?.cache_read);
  if (read !== undefined && read > 0) cost.cache.read = read;
  const write = cacheWritePrice(pricings) ?? flatPrice(flat?.cache_write);
  if (write !== undefined && write > 0) cost.cache.write = write;
  return cost;
}

// feeRange is every rate a frontend fee item holds, with the one unit
// they are in. undefined where they are in no unit, or in more than one.
function feeRange(variable, fee) {
  const rates = [];
  let unit;
  for (const item of variable ?? []) {
    if (!isRecord(item) || item.feeItemCode !== fee) continue;
    for (const record of item.feeRecords ?? []) {
      if (!isRecord(record)) continue;
      const charge = (record.components ?? []).find((part) =>
        isRecord(part) && part.code === 'chargeUnit'
      );
      const said = isRecord(charge) ? charge.value : undefined;
      const rate = Number(record.feeRate);
      if (!Number.isFinite(rate) || rate < 0) continue;
      if (unit === undefined) unit = said;
      else if (unit !== said) return undefined;
      rates.push(rate);
    }
  }
  return rates.length > 0 ? { rates, unit } : undefined;
}

// videoRates are what a video costs: the rates /models lists for it,
// which are what is charged now, else the frontend's own records with the
// discount the endpoints it is served on are running, which are its
// prices before that discount.
function videoRates(pricings, variable, discounts) {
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
      if (isRecord(row) && row.currency === USD) take(row.value, row.unit);
    }
  }
  if (rates.length > 0) return { rates, unit };
  const discount = discounts.length > 0 ? Math.min(...discounts) : 1;
  const factor = discount > 0 && discount <= 1 ? discount : 1;
  for (const fee of VIDEO_FEES) {
    const said = feeRange(variable, fee);
    if (!said) continue;
    for (const rate of said.rates) take(rate * factor, said.unit);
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
// video tokens. undefined where ZenMux gives no price, or gives it in a
// unit that isn't one of these.
export function videoTag(pricings, variable, discounts) {
  const { rates, unit } = videoRates(pricings, variable, discounts);
  if (rates.length === 0) return undefined;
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
