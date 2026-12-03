"use strict";

// Produces the JSON answers the real RPC handlers (lib/rpc.js) give, using a
// real SellerEngine for previews, so the Python client check parses exactly
// what the server sends. Usage: node fixtures.js <output.json>
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createHandlers} = require("../../lib/rpc");
const {SellerEngine} = require("../../lib/engine");
const {normalizeConfig} = require("../../lib/config");

async function main(output) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nms-fixtures-"));
  const configPath = path.join(dir, "sellers.json");
  fs.writeFileSync(configPath, JSON.stringify({tickIntervalMinutes: 15, onlyTypeIDs: [34, 35]}, null, 2));
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);
  const engine = new SellerEngine({
    config: normalizeConfig({}),
    daemon: {call: async () => ({})},
    escrowState: {listEscrowRecords: () => [], getEscrowRecord: () => null, putEscrowRecordDurable: () => ({})},
    internals: null,
    stateStore: {
      load: () => ({
        temporaryOrderIDs: [], totals: {fills: 3, units: 420, isk: 2100}, lastTickAtMs: now - 60000,
        pendingCatchUpChecks: 0, orderStats: {11: {fills: 3, units: 420, isk: 2100, lastFillAtMs: now - 120000}},
        activity: [
          {at: now - 120000, kind: "fill", orderID: "11", characterID: 90000001, typeID: 34, stationID: 60003760,
            quantity: 120, price: 5, isk: 600, remainingAfter: 580, referencePrice: 5.2, referenceSource: "eveAverage",
            chancePercent: 35, offline: false},
          {at: now - 60000, kind: "fill", orderID: "11", characterID: 90000001, typeID: 34, stationID: 60003760,
            quantity: 300, price: 5, isk: 1500, remainingAfter: 280, referencePrice: 5.2, referenceSource: "eveAverage",
            chancePercent: 35, offline: true},
        ],
      }),
      save() {},
    },
    prices: {reference: async ({typeID}) => (typeID === 36 ? null : {price: typeID === 34 ? 5.2 : 20, source: typeID === 34 ? "eveAverage" : "local"})},
    log: {info() {}, warn() {}},
    now: () => now,
  });
  const service = {
    configPath,
    maybeReloadConfig() {},
    reloadConfig() {},
    status: () => ({
      serverNowMs: now, enabled: true, dryRun: false, priceCheck: true, referenceSource: "auto",
      tickIntervalMs: 900000, chanceAtReference: 0.35, fullChancePriceRatio: 1, minimumPriceRatio: 0.7,
      offlineCatchUp: true, pendingCatchUpChecks: 4, nextTickAtMs: now + 300000, checking: false,
      loadError: "", configWarning: "", state: "ok", selfCheckOk: true, problems: [], totals: engine.totals(),
    }),
    resolveRegion: () => 10000002,
    preview: (order) => engine.preview(order),
    listBuyOrders: async () => [
      {orderID: "11", typeID: 34, stationID: 60003760, regionID: 10000002, price: 5, remaining: 280, entered: 700,
        minVolume: 1, issuedAt: "2026-11-26T10:00:00.000Z", durationDays: 90, isCorp: false},
      {orderID: "12", typeID: 35, stationID: 60003760, regionID: 10000002, price: 9, remaining: 50, entered: 50,
        minVolume: 1, issuedAt: "2026-11-26T11:00:00.000Z", durationDays: 30, isCorp: false},
      {orderID: "13", typeID: 36, stationID: 60003760, regionID: 10000002, price: 9, remaining: 5, entered: 5,
        minVolume: 1, issuedAt: "2026-11-26T11:00:00.000Z", durationDays: 30, isCorp: false},
    ],
    orderStats: (id) => engine.orderStats(id),
    hasPendingSaga: () => false,
    activity: (options) => engine.activity(options),
    totals: () => engine.totals(),
    runOnce: async () => ({state: "ok", orders: 3, rolled: 39, fills: 1, units: 12, unmatched: 2,
      offlineChecks: 12, offlinePending: 100}),
  };
  const handlers = createHandlers({getService: () => service, hasStaff: () => true, version: "test"});
  const session = {characterID: 90000001};
  const ask = async (name, input) => JSON.parse(await handlers[`Handle_NpcSellers${name}`]([JSON.stringify(input || {})], session));
  const fixtures = {
    GetState: await ask("GetState"),
    GetOrders: await ask("GetOrders"),
    Activity: await ask("Activity", {limit: 200}),
    QuoteOrder: await ask("Quote", {typeID: 34, price: 4, quantity: 1000, stationID: 60003760, duration: 30, minVolume: 1}),
    QuoteImmediate: await ask("Quote", {typeID: 34, price: 6, quantity: 10, stationID: 60003760, duration: 0}),
    RunNow: await ask("RunNow"),
  };
  // The answer to a successful save is the state plus a message.
  fixtures.Configure = {...fixtures.GetState, changed: ["tickIntervalMinutes"], message: "Settings saved."};
  for (const [name, value] of Object.entries(fixtures)) {
    if (!value.success) throw new Error(`${name} fixture failed: ${value.message}`);
  }
  fs.writeFileSync(output, JSON.stringify(fixtures, null, 2));
}

main(process.argv[2]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
