"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {clamp, positive} = require("./policy");

const DEFAULTS = Object.freeze({
  enabled: true,
  dryRun: false,
  tickIntervalMinutes: 15,
  initialDelaySeconds: 60,
  priceCheck: true,
  chanceAtReference: 0.35,
  fullChancePriceRatio: 1.0,
  minimumPriceRatio: 0.7,
  batchMinPercent: 0.01,
  batchMaxPercent: 10,
  batchSkew: 2,
  maxFillsPerTick: 50,
  includeCorporationOrders: false,
  onlyTypeIDs: [],
  excludeTypeIDs: [],
  offlineCatchUp: Object.freeze({enabled: false, maxHours: 24, checksPerTick: 12}),
  reference: Object.freeze({
    source: "auto",
    esiPricesUrl: "https://esi.evetech.net/latest/markets/prices/?datasource=tranquility",
    cacheHours: 12,
    timeoutMs: 8000,
  }),
});

const REFERENCE_SOURCES = new Set(["auto", "eveAverage", "local"]);

function idList(value) {
  return (Array.isArray(value) ? value : [])
    .map((entry) => Math.floor(Number(entry)))
    .filter((entry) => Number.isFinite(entry) && entry > 0);
}

function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const reference = input.reference && typeof input.reference === "object" ? input.reference : {};
  const offline = input.offlineCatchUp && typeof input.offlineCatchUp === "object" ? input.offlineCatchUp : {};
  const source = REFERENCE_SOURCES.has(reference.source) ? reference.source : DEFAULTS.reference.source;
  return {
    enabled: input.enabled !== false,
    dryRun: input.dryRun === true,
    // One minute floor: every tick makes one daemon call per open buy order.
    tickIntervalMs: Math.max(1, positive(input.tickIntervalMinutes, DEFAULTS.tickIntervalMinutes)) * 60000,
    initialDelayMs: Math.max(5, positive(input.initialDelaySeconds, DEFAULTS.initialDelaySeconds)) * 1000,
    priceCheck: input.priceCheck !== false,
    chanceAtReference: clamp(Number(input.chanceAtReference ?? DEFAULTS.chanceAtReference) || 0, 0, 1),
    fullChancePriceRatio: positive(input.fullChancePriceRatio, DEFAULTS.fullChancePriceRatio),
    minimumPriceRatio: Math.max(0, Number(input.minimumPriceRatio ?? DEFAULTS.minimumPriceRatio) || 0),
    batchMinPercent: clamp(Number(input.batchMinPercent ?? DEFAULTS.batchMinPercent) || 0, 0, 100),
    batchMaxPercent: clamp(positive(input.batchMaxPercent, DEFAULTS.batchMaxPercent), 0, 100),
    batchSkew: positive(input.batchSkew, DEFAULTS.batchSkew),
    maxFillsPerTick: Math.max(1, Math.floor(positive(input.maxFillsPerTick, DEFAULTS.maxFillsPerTick))),
    includeCorporationOrders: input.includeCorporationOrders === true,
    onlyTypeIDs: idList(input.onlyTypeIDs),
    excludeTypeIDs: idList(input.excludeTypeIDs),
    offlineCatchUp: {
      enabled: offline.enabled === true,
      maxMs: positive(offline.maxHours, DEFAULTS.offlineCatchUp.maxHours) * 3600000,
      checksPerTick: Math.max(1, Math.floor(positive(offline.checksPerTick, DEFAULTS.offlineCatchUp.checksPerTick))),
    },
    reference: {
      source,
      esiPricesUrl: String(reference.esiPricesUrl || DEFAULTS.reference.esiPricesUrl),
      cacheMs: positive(reference.cacheHours, DEFAULTS.reference.cacheHours) * 3600000,
      timeoutMs: positive(reference.timeoutMs, DEFAULTS.reference.timeoutMs),
    },
  };
}

function loadConfig(filePath = path.join(__dirname, "..", "config", "sellers.json")) {
  let raw = {};
  let error = "";
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (caught) {
    // A broken config must not silently run with different rules than the
    // player wrote: the service refuses to start and logs this error.
    error = `${filePath}: ${String(caught && caught.message || caught)}`;
  }
  const config = normalizeConfig(raw);
  if (error) {
    config.enabled = false;
    config.loadError = error;
  }
  return config;
}

module.exports = {DEFAULTS, loadConfig, normalizeConfig};
