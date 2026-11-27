"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {clamp, positive} = require("./policy");

const CONFIG_PATH = path.join(__dirname, "..", "config", "sellers.json");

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

const REFERENCE_SOURCES = ["auto", "eveAverage", "local"];

// Every setting a player can edit, in display order. The in-game Settings tab
// renders this list, saveSettings validates against it, and the Launcher's
// Configure form (evejs-launcher.mod.json) declares the same keys; a test
// keeps the two in step.
const FIELDS = Object.freeze([
  {id: "enabled", group: "general", type: "boolean", key: ["enabled"],
    label: "NPC sellers active",
    help: "Master switch. Off: no buy order is touched. The window and price advice keep working."},
  {id: "dryRun", group: "general", type: "boolean", key: ["dryRun"],
    label: "Dry run (log only)",
    help: "Rolls the dice and writes what would be sold to the server console, but changes nothing."},
  {id: "tickIntervalMinutes", group: "general", type: "number", key: ["tickIntervalMinutes"],
    minimum: 1, maximum: 1440, step: 1,
    label: "Minutes between checks",
    help: "Every check gives each open buy order one roll. Lower = fills arrive more often."},
  {id: "initialDelaySeconds", group: "general", type: "integer", key: ["initialDelaySeconds"],
    minimum: 5, maximum: 3600, advanced: true,
    label: "First check after server start (seconds)",
    help: "Gives EveJS time to finish starting before the first check."},

  {id: "priceCheck", group: "pricing", type: "boolean", key: ["priceCheck"],
    label: "Compare bids with a fair price",
    help: "On: low bids fill less often or never. Off: every buy order gets the flat chance, whatever it bids."},
  {id: "chanceAtReference", group: "pricing", type: "number", key: ["chanceAtReference"],
    minimum: 0, maximum: 1, step: 0.01,
    label: "Chance per check at a fair bid (0-1)",
    help: "0.35 means a 35% chance per check that NPC sellers deliver a batch."},
  {id: "fullChancePriceRatio", group: "pricing", type: "number", key: ["fullChancePriceRatio"],
    minimum: 0.01, maximum: 10, step: 0.01,
    label: "Bid / fair price for the full chance",
    help: "1.0 = bidding the fair price gets the full chance. 1.1 = you must bid 10% above it."},
  {id: "minimumPriceRatio", group: "pricing", type: "number", key: ["minimumPriceRatio"],
    minimum: 0, maximum: 10, step: 0.01,
    label: "Bid / fair price below which nothing fills",
    help: "0.7 = bids under 70% of the fair price never fill. Between this and the full-chance ratio the chance rises linearly."},
  {id: "referenceSource", group: "pricing", type: "choice", key: ["reference", "source"],
    choices: [
      {value: "auto", label: "EVE average, then local market"},
      {value: "eveAverage", label: "EVE average only"},
      {value: "local", label: "Local market only"},
    ],
    label: "Fair price source",
    help: "EVE average is CCP's public Tranquility average (no login). Local is the cheapest sell order in the order's region on this server."},
  {id: "referenceCacheHours", group: "pricing", type: "number", key: ["reference", "cacheHours"],
    minimum: 0.25, maximum: 168, step: 0.25, advanced: true,
    label: "Refresh EVE average prices every (hours)",
    help: "How long downloaded EVE average prices are reused."},

  {id: "batchMinPercent", group: "batches", type: "number", key: ["batchMinPercent"],
    minimum: 0, maximum: 100, step: 0.01,
    label: "Smallest batch (% of remaining)",
    help: "A successful check delivers at least this share of what the order still wants (never less than 1 unit or the order's minimum volume)."},
  {id: "batchMaxPercent", group: "batches", type: "number", key: ["batchMaxPercent"],
    minimum: 0, maximum: 100, step: 0.01,
    label: "Largest batch (% of remaining)",
    help: "A successful check delivers at most this share of what the order still wants."},
  {id: "batchSkew", group: "batches", type: "number", key: ["batchSkew"],
    minimum: 0.1, maximum: 10, step: 0.1,
    label: "Batch skew",
    help: "Higher = small batches are more common. 1 = every size between smallest and largest is equally likely."},
  {id: "maxFillsPerTick", group: "batches", type: "integer", key: ["maxFillsPerTick"],
    minimum: 1, maximum: 10000, advanced: true,
    label: "Most fills per check",
    help: "Safety cap on deliveries in one check, across all orders."},

  {id: "includeCorporationOrders", group: "orders", type: "boolean", key: ["includeCorporationOrders"],
    label: "Also fill corporation buy orders",
    help: "Corporation-wallet buy orders are skipped unless this is on."},
  {id: "onlyTypeIDs", group: "orders", type: "idList", key: ["onlyTypeIDs"], inGameOnly: true,
    label: "Only these type IDs (comma separated, empty = all)",
    help: "When set, NPC sellers fill only buy orders for these item type IDs."},
  {id: "excludeTypeIDs", group: "orders", type: "idList", key: ["excludeTypeIDs"], inGameOnly: true,
    label: "Never these type IDs (comma separated)",
    help: "Buy orders for these item type IDs are never filled."},

  {id: "offlineEnabled", group: "offline", type: "boolean", key: ["offlineCatchUp", "enabled"],
    label: "Catch up on checks missed while the server was off",
    help: "Missed checks are replayed gradually after a restart, against current prices and the orders that exist now."},
  {id: "offlineMaxHours", group: "offline", type: "number", key: ["offlineCatchUp", "maxHours"],
    minimum: 1, maximum: 720, step: 1,
    label: "Longest offline time that counts (hours)",
    help: "Downtime beyond this is ignored."},
  {id: "offlineChecksPerTick", group: "offline", type: "integer", key: ["offlineCatchUp", "checksPerTick"],
    minimum: 1, maximum: 1000,
    label: "Missed checks replayed per live check",
    help: "Spreads the catch-up out so a long downtime does not dump everything at once."},
]);

const GROUPS = Object.freeze([
  {id: "general", label: "General"},
  {id: "pricing", label: "Fair price"},
  {id: "batches", label: "Batches"},
  {id: "orders", label: "Which orders"},
  {id: "offline", label: "Offline catch-up"},
]);

function idList(value) {
  return (Array.isArray(value) ? value : [])
    .map((entry) => Math.floor(Number(entry)))
    .filter((entry) => Number.isFinite(entry) && entry > 0);
}

function getPath(object, key) {
  let current = object;
  for (const part of key) {
    if (!current || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

function setPath(object, key, value) {
  let current = object;
  for (const part of key.slice(0, -1)) {
    if (!current[part] || typeof current[part] !== "object" || Array.isArray(current[part])) current[part] = {};
    current = current[part];
  }
  current[key[key.length - 1]] = value;
}

function fieldDefault(field) {
  const value = getPath(DEFAULTS, field.key);
  return Array.isArray(value) ? [...value] : value;
}

function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const reference = input.reference && typeof input.reference === "object" ? input.reference : {};
  const offline = input.offlineCatchUp && typeof input.offlineCatchUp === "object" ? input.offlineCatchUp : {};
  const source = REFERENCE_SOURCES.includes(reference.source) ? reference.source : DEFAULTS.reference.source;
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

function revisionOf(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

// The settings file as written, plus a revision that changes whenever the
// file does (an in-game save, the Launcher's Configure form, or a text editor).
function readRawConfig(filePath = CONFIG_PATH) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return {raw: {}, text: "", revision: revisionOf(""), missing: true};
    throw error;
  }
  const parsed = JSON.parse(text.replace(/^﻿/, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("settings must be a JSON object");
  return {raw: parsed, text, revision: revisionOf(text), missing: false};
}

function loadConfig(filePath = CONFIG_PATH) {
  let raw = {};
  let error = "";
  let revision = "";
  try {
    const read = readRawConfig(filePath);
    raw = read.raw;
    revision = read.revision;
  } catch (caught) {
    // A broken config must not silently run with different rules than the
    // player wrote: the service refuses to trade and logs this error.
    error = `${filePath}: ${String(caught && caught.message || caught)}`;
  }
  const config = normalizeConfig(raw);
  config.revision = revision;
  if (error) {
    config.enabled = false;
    config.loadError = error;
  }
  return config;
}

// The values the Settings tab shows: what the file says, or the default when
// a key is missing. Values are shown as stored, not as normalized.
function settingsView(raw) {
  const values = {};
  for (const field of FIELDS) {
    const stored = getPath(raw, field.key);
    values[field.id] = stored === undefined ? fieldDefault(field) : stored;
  }
  return values;
}

function publicFields() {
  return FIELDS.map((field) => ({...field, default: fieldDefault(field)}));
}

function validateField(field, value) {
  const fail = (why) => { throw new Error(`${field.label}: ${why}`); };
  switch (field.type) {
    case "boolean":
      if (typeof value !== "boolean") fail("must be on or off");
      return value;
    case "integer":
    case "number": {
      const number = typeof value === "string" ? Number(value.trim().replace(",", ".")) : Number(value);
      if (typeof value === "boolean" || value === null || value === "" || !Number.isFinite(number)) fail("must be a number");
      if (field.type === "integer" && !Number.isInteger(number)) fail("must be a whole number");
      if (field.minimum !== undefined && number < field.minimum) fail(`must be at least ${field.minimum}`);
      if (field.maximum !== undefined && number > field.maximum) fail(`must be at most ${field.maximum}`);
      return number;
    }
    case "choice":
      if (!field.choices.some((choice) => choice.value === value)) fail("is not one of the offered choices");
      return value;
    case "idList": {
      const parts = Array.isArray(value)
        ? value
        : String(value ?? "").split(/[\s,;]+/).filter(Boolean);
      const ids = parts.map((part) => Number(part));
      if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) fail("must be whole, positive type IDs");
      if (ids.length > 5000) fail("too many type IDs");
      return [...new Set(ids)];
    }
    default:
      return fail("unsupported setting");
  }
}

// Writes the changed values into the settings file, keeping every other key
// (and anything the Launcher or a text editor added) as it was. Refuses when
// the file changed since the caller read `revision`, so two editors cannot
// silently overwrite each other.
function saveSettings(values, revision, filePath = CONFIG_PATH) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("No settings were sent");
  const current = readRawConfig(filePath);
  if (revision !== undefined && revision !== null && revision !== current.revision) {
    const error = new Error("The settings file changed since this window loaded it. Reload, then make your change again.");
    error.code = "STALE_REVISION";
    throw error;
  }
  const next = JSON.parse(JSON.stringify(current.raw));
  const changed = [];
  for (const [id, value] of Object.entries(values)) {
    const field = FIELDS.find((entry) => entry.id === id);
    if (!field) throw new Error(`Unknown setting ${id}`);
    const valid = validateField(field, value);
    if (JSON.stringify(getPath(next, field.key)) !== JSON.stringify(valid)) {
      setPath(next, field.key, valid);
      changed.push(id);
    }
  }
  const view = settingsView(next);
  if (Number(view.batchMinPercent) > Number(view.batchMaxPercent)) {
    throw new Error("Smallest batch cannot be larger than the largest batch");
  }
  if (Number(view.minimumPriceRatio) > Number(view.fullChancePriceRatio)) {
    throw new Error("The no-fill ratio cannot be above the full-chance ratio");
  }
  if (changed.length === 0) return {revision: current.revision, raw: current.raw, changed};
  const newline = /\r\n/.test(current.text) ? "\r\n" : "\n";
  const text = JSON.stringify(next, null, 2).replace(/\n/g, newline) + newline;
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text);
  fs.renameSync(temporary, filePath);
  return {revision: revisionOf(text), raw: next, changed};
}

module.exports = {
  CONFIG_PATH, DEFAULTS, FIELDS, GROUPS, REFERENCE_SOURCES,
  loadConfig, normalizeConfig, publicFields, readRawConfig, revisionOf, saveSettings, settingsView, validateField,
};
