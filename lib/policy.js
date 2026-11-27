"use strict";

// Pure decision rules: no I/O, no EveJS imports. Covered by test/policy.test.js.

function positive(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

// Chance that an NPC seller accepts a bid this tick.
//   bid >= reference * fullChancePriceRatio  -> chanceAtReference
//   bid <  reference * minimumPriceRatio     -> 0 (lowball, never fills)
//   in between                               -> linear
function fillChance(bidPrice, referencePrice, config) {
  const bid = positive(bidPrice);
  const reference = positive(referencePrice);
  if (!bid || !reference) return 0;
  const base = clamp(Number(config.chanceAtReference) || 0, 0, 1);
  const full = positive(config.fullChancePriceRatio, 1);
  const floor = clamp(Number(config.minimumPriceRatio) || 0, 0, full);
  const ratio = bid / reference;
  if (ratio >= full) return base;
  if (ratio < floor || full === floor) return 0;
  return base * ((ratio - floor) / (full - floor));
}

// Units delivered by one successful roll. `draw` is a uniform sample in [0, 1).
// Skew > 1 makes small batches more common, with occasional larger ones.
// A fill is never smaller than the order's minimum volume (EVE rule), unless
// less than that remains.
function batchQuantity(remaining, minVolume, config, draw) {
  const left = Math.floor(positive(remaining));
  if (left <= 0) return 0;
  const low = clamp(Number(config.batchMinPercent) || 0, 0, 100);
  const high = clamp(positive(config.batchMaxPercent, 10), low, 100);
  const skew = positive(config.batchSkew, 1);
  const sample = clamp(Number(draw) || 0, 0, 1);
  const percent = low + (high - low) * Math.pow(sample, skew);
  let quantity = Math.max(1, Math.floor(left * percent / 100));
  quantity = Math.max(quantity, Math.floor(positive(minVolume, 1)));
  return Math.min(left, quantity);
}

// Smallest and largest batch one successful roll can deliver right now.
function batchRange(remaining, minVolume, config) {
  const left = Math.floor(positive(remaining));
  if (left <= 0) return {min: 0, max: 0};
  return {
    min: batchQuantity(left, minVolume, config, 0),
    max: batchQuantity(left, minVolume, config, 0.999999999),
  };
}

module.exports = {batchQuantity, batchRange, clamp, fillChance, positive};
