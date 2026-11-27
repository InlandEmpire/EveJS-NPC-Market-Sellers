"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createHandlers, installRpc} = require("../lib/rpc");

const SESSION = {characterID: 90000001};
const STAFF = {characterID: 90000001, staff: true};

function fakeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nms-rpc-"));
  const configPath = path.join(dir, "sellers.json");
  fs.writeFileSync(configPath, JSON.stringify({tickIntervalMinutes: 15}));
  const calls = [];
  return {
    calls,
    configPath,
    maybeReloadConfig() { calls.push("maybeReload"); },
    reloadConfig(reason) { calls.push(`reload:${reason}`); },
    status: () => ({enabled: true, tickIntervalMs: 900000}),
    resolveRegion: (stationID, fallback) => (stationID === 60003760 ? 10000002 : fallback),
    async preview(order) {
      calls.push(["preview", order]);
      return {reason: "eligible", eligible: true, chancePercent: 35, referencePrice: 100, minBatch: 1, maxBatch: 9};
    },
    async listBuyOrders(id) {
      calls.push(["list", id]);
      return [
        {orderID: "11", typeID: 34, stationID: 60003760, regionID: 10000002, price: 5, remaining: 100, entered: 200, minVolume: 1, isCorp: false},
        {orderID: "12", typeID: 35, stationID: 60003760, regionID: 10000002, price: 10, remaining: 10, entered: 10, minVolume: 1, isCorp: false},
      ];
    },
    orderStats: (id) => (id === "11" ? {fills: 2, units: 100, isk: 500} : null),
    hasPendingSaga: () => false,
    activity: (options) => [{orderID: "11", characterID: options.characterID}],
    totals: () => ({fills: 2, units: 100, isk: 500}),
    async runOnce() { calls.push("run"); return {state: "ok", fills: 0}; },
  };
}

function handlers(service) {
  return createHandlers({getService: () => service, hasStaff: (session) => Boolean(session.staff), version: "9.9.9"});
}

const call = async (handler, input, session = SESSION) => JSON.parse(await handler([JSON.stringify(input)], session));

test("state lists every setting with its current value", async () => {
  const service = fakeService();
  const result = await call(handlers(service).Handle_NpcSellersGetState, {});
  assert.equal(result.success, true);
  assert.equal(result.version, "9.9.9");
  assert.equal(result.values.tickIntervalMinutes, 15);
  assert.ok(result.fields.some((field) => field.id === "referenceSource" && field.choices.length === 3));
  assert.equal(result.canConfigure, false);
  assert.ok(result.revision);
});

test("a quote resolves the station's region and flags immediate purchases", async () => {
  const service = fakeService();
  const result = await call(handlers(service).Handle_NpcSellersQuote,
    {typeID: 34, price: 90, quantity: 10, stationID: 60003760, regionID: 1, duration: 0, minVolume: 2});
  assert.equal(result.success, true);
  assert.equal(result.preview.immediate, true);
  const [, order] = service.calls.find((entry) => entry[0] === "preview");
  assert.deepEqual(order, {typeID: 34, price: 90, remaining: 10, minVolume: 2, regionID: 10000002, isCorp: false});
});

test("orders come with previews, statistics and a summary", async () => {
  const service = fakeService();
  const result = await call(handlers(service).Handle_NpcSellersGetOrders, {});
  assert.equal(result.orders.length, 2);
  assert.equal(result.orders[0].stats.units, 100);
  assert.equal(result.orders[0].preview.chancePercent, 35);
  assert.equal(result.summary.escrowISK, 5 * 100 + 10 * 10);
  assert.equal(result.summary.filledUnits, 100);
  assert.deepEqual(service.calls.find((entry) => entry[0] === "list"), ["list", 90000001]);
});

test("only staff may save settings or start a check", async () => {
  const service = fakeService();
  const h = handlers(service);
  const denied = await call(h.Handle_NpcSellersConfigure, {values: {tickIntervalMinutes: 5}});
  assert.equal(denied.success, false);
  assert.match(denied.message, /server owner or a GM/);
  assert.equal(JSON.parse(fs.readFileSync(service.configPath, "utf8")).tickIntervalMinutes, 15);
  assert.equal((await call(h.Handle_NpcSellersRunNow, {})).success, false);

  const state = await call(h.Handle_NpcSellersGetState, {}, STAFF);
  const saved = await call(h.Handle_NpcSellersConfigure, {values: {tickIntervalMinutes: 5}, revision: state.revision}, STAFF);
  assert.equal(saved.success, true, saved.message);
  assert.deepEqual(saved.changed, ["tickIntervalMinutes"]);
  assert.equal(JSON.parse(fs.readFileSync(service.configPath, "utf8")).tickIntervalMinutes, 5);
  assert.ok(service.calls.some((entry) => typeof entry === "string" && entry.startsWith("reload:")));
  assert.equal((await call(h.Handle_NpcSellersRunNow, {}, STAFF)).success, true);
});

test("a stale save reports its code so the window can say reload", async () => {
  const service = fakeService();
  const result = await call(handlers(service).Handle_NpcSellersConfigure, {values: {tickIntervalMinutes: 5}, revision: "old"}, STAFF);
  assert.equal(result.success, false);
  assert.equal(result.code, "STALE_REVISION");
});

test("activity shows only the caller's sales unless staff asks for all", async () => {
  const service = fakeService();
  const h = handlers(service);
  assert.equal((await call(h.Handle_NpcSellersActivity, {all: true})).activity[0].characterID, 90000001);
  assert.equal((await call(h.Handle_NpcSellersActivity, {all: true}, STAFF)).activity[0].characterID, 0);
});

test("requests need a character and readable input", async () => {
  const h = handlers(fakeService());
  assert.equal(JSON.parse(await h.Handle_NpcSellersGetState([], {})).success, false);
  assert.equal(JSON.parse(await h.Handle_NpcSellersQuote(["not json"], SESSION)).success, false);
  const wide = JSON.parse(await h.Handle_NpcSellersQuote([{type: "wstring", value: JSON.stringify({typeID: 34, price: 1})}], SESSION));
  assert.equal(wide.success, true, "native wide strings are accepted");
  const gone = createHandlers({getService: () => null});
  assert.match(JSON.parse(await gone.Handle_NpcSellersGetState([], SESSION)).message, /not running/);
});

test("handlers attach once and never replace an existing method", () => {
  class Market {
    Handle_NpcSellersGetState() { return "theirs"; }
  }
  assert.equal(installRpc(Market, {hasStaff: () => false}), true);
  assert.equal(installRpc(Market, {hasStaff: () => false}), false);
  assert.equal(new Market().Handle_NpcSellersGetState(), "theirs");
  assert.equal(typeof Market.prototype.Handle_NpcSellersQuote, "function");
});
