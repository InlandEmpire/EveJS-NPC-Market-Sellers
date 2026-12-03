"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {SellerEngine, createBridgedCall} = require("../lib/engine");
const {normalizeConfig} = require("../lib/config");

const quiet = {info() {}, warn() {}};

// In-memory stand-in for the market daemon plus the parts of EveJS the engine
// touches. The crossing hook imitates EveJS: it matches NPC sell rows from the
// (bridged) book, fills both orders and rewrites the escrow record.
function world({hookMatches = true, seedSellSupported = true, matcher = false} = {}) {
  const orders = new Map();
  const escrow = new Map();
  const delivered = [];
  const placements = [];
  const matcherCalls = [];
  let nextID = 1000;
  const view = (o) => ({order_id: o.id, owner_id: o.owner, is_corp: o.corp, state: o.state, source: o.source,
    row: {order_id: o.id, price: o.price, vol_remaining: o.remaining, type_id: o.type, bid: o.bid,
      min_volume: o.minVolume, station_id: o.station || 60003760, region_id: 10000002, solar_system_id: 30000142,
      range_value: -1, source: o.source}});
  const daemon = {
    calls: [],
    async call(method, params) {
      daemon.calls.push(method);
      if (method === "Health") return {capabilities: ["idempotent-fill-v1"]};
      if (method === "GetOrder") { const o = orders.get(String(params.order_id)); return o ? view(o) : null; }
      if (method === "GetOrders") {
        const rows = [...orders.values()].filter((o) => o.state === "open" && o.type === params.type_id).map((o) => view(o).row);
        return {sells: rows.filter((r) => !r.bid), buys: rows.filter((r) => r.bid)};
      }
      if (method === "PlaceOrder") {
        const id = String(nextID++);
        orders.set(id, {id, owner: params.owner_id, corp: false, state: "open", source: params.source,
          price: params.price, remaining: params.quantity, type: params.type_id, bid: params.bid, minVolume: 1,
          station: params.station_id});
        placements.push(params);
        return {order_id: id};
      }
      if (method === "CancelOrder") { orders.get(String(params.order_id)).state = "cancelled"; return {}; }
      throw new Error(`unexpected ${method}`);
    },
  };
  const addBuy = (id, fields = {}) => {
    const o = {id, owner: 90000001, corp: false, state: "open", source: "player", price: 100, remaining: 1000,
      type: 34, bid: true, minVolume: 1, ...fields};
    orders.set(id, o);
    escrow.set(id, {orderId: id, escrowType: "buy", remainingQuantity: o.remaining, escrowAmount: o.price * o.remaining});
    return o;
  };
  const bridged = {call: null};
  const notices = [];
  const STRUCTURE = 1030000000000;
  // EveJS 261126.2: sell rows in an Upwell structure are only visible to a
  // match that carries a session with market access there.
  const visible = (row, session) => Number(row.station_id) < STRUCTURE || Boolean(session && session.charid);
  async function cross({buyOrderID, price, want, session}) {
    const buy = orders.get(String(buyOrderID));
    const book = await bridged.call("GetOrders", {region_id: 10000002, type_id: buy.type});
    const sell = hookMatches
      ? book.sells.find((r) => r.source === "seed" && r.price <= price && visible(r, session))
      : null;
    if (!sell) return 0;
    const quantity = Math.min(want, sell.vol_remaining);
    const sellOrder = orders.get(String(sell.order_id));
    sellOrder.remaining -= quantity; if (sellOrder.remaining === 0) sellOrder.state = "filled";
    buy.remaining -= quantity; if (buy.remaining === 0) buy.state = "filled";
    delivered.push({owner: buy.owner, type: buy.type, quantity});
    escrow.set(buy.id, {...escrow.get(buy.id), orderId: buy.id, escrowType: "buy", remainingQuantity: buy.remaining, escrowAmount: price * buy.remaining});
    return quantity;
  }
  const hooks = {
    seedSellSupported,
    reasonPartial: "PartialFill",
    reasonFilled: "Filled",
    notifyOwnOrdersChanged: (characterID, orders, reason) => { notices.push({characterID, reason, remaining: orders[0].row.vol_remaining}); },
    // Like EveJS's, it passes no session on to the matcher.
    async applyBuyOrderCrossingAfterModify(session, order, price) {
      const buy = orders.get(String(order.order_id));
      const want = order.row.vol_remaining;
      const bought = await cross({buyOrderID: order.order_id, price, want, session: null});
      if (!bought) { // EveJS rewrites escrow from the volume it was shown
        escrow.set(buy.id, {orderId: buy.id, escrowType: "buy", remainingQuantity: want, escrowAmount: price * want});
        return {state: "open", vol_remaining: want};
      }
      return {state: buy.state, vol_remaining: buy.remaining};
    },
  };
  if (matcher) {
    hooks.matchSellOrdersForBuyer = async (args) => {
      matcherCalls.push(args);
      const boughtQuantity = await cross({
        buyOrderID: args.crossingOrderID, price: args.maxPrice, want: args.requestedQuantity, session: args.session,
      });
      return {boughtQuantity};
    };
    hooks.buildNativeStationMetadata = (stationID) => ({station_id: stationID, region_id: 10000002});
  }
  const escrowState = {
    listEscrowRecords: () => [...escrow.values()],
    getEscrowRecord: (id) => escrow.get(String(id)),
    putEscrowRecordDurable: (record) => { escrow.set(String(record.orderId), record); return {success: true}; },
  };
  let saved = {temporaryOrderIDs: [], totals: {fills: 0, units: 0, isk: 0}};
  const stateStore = {load: () => JSON.parse(JSON.stringify(saved)), save: (s) => { saved = JSON.parse(JSON.stringify(s)); }};
  const logged = [];
  const log = {info: (line) => logged.push(line), warn: (line) => logged.push(line)};
  const build = (configOverrides = {}, {random = () => 0, reference = 100, state, now, sessionFor} = {}) => {
    if (state) saved = state;
    const engine = new SellerEngine({
      config: normalizeConfig(configOverrides), daemon, escrowState, internals: hooks, stateStore,
      prices: {reference: async () => (reference ? {price: reference, source: "test"} : null)}, log, random, now,
      sessionFor,
    });
    bridged.call = createBridgedCall(daemon.call.bind(daemon), engine.temporaryOrderIDs);
    return engine;
  };
  return {orders, escrow, delivered, notices, daemon, addBuy, build, hooks, placements, matcherCalls, logged,
    STRUCTURE, saved: () => saved};
}

test("fills a random batch of a fair buy order and cleans up", async () => {
  const w = world();
  w.addBuy("1");
  let n = 0;
  const engine = w.build({}, {random: () => [0.1, 0.999999][n++] ?? 0}); // roll (<0.35), then batch draw
  const result = await engine.tick();
  assert.equal(result.fills, 1);
  assert.equal(result.units, 99);
  assert.equal(w.orders.get("1").remaining, 901);
  assert.deepEqual(w.delivered, [{owner: 90000001, type: 34, quantity: 99}]);
  assert.equal(w.escrow.get("1").remainingQuantity, 901);
  assert.equal(engine.temporaryOrderIDs.size, 0);
  assert.equal([...w.orders.values()].filter((o) => !o.bid && o.state === "open").length, 0, "no NPC sell order left listed");
  assert.equal(w.saved().totals.units, 99);
  assert.deepEqual(w.notices, [{characterID: 90000001, reason: "PartialFill", remaining: 901}]);
});

test("orders with a fill already in flight are left alone", async () => {
  const w = world();
  w.addBuy("1");
  w.escrow.get("1").pendingFill = {orderID: "5", crossingOrderID: "1"};
  const result = await w.build().tick();
  assert.equal(result.evaluated, 0);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("a failed roll changes nothing", async () => {
  const w = world();
  w.addBuy("1");
  const result = await w.build({}, {random: () => 0.9}).tick();
  assert.equal(result.fills, 0);
  assert.equal(w.orders.get("1").remaining, 1000);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("lowball bids and unknown prices are skipped without rolling", async () => {
  const w = world();
  w.addBuy("1", {price: 50});
  const low = await w.build().tick();
  assert.equal(low.lowball, 1);
  assert.equal(low.rolled, 0);
  const none = await w.build({}, {reference: 0}).tick();
  assert.equal(none.noReference, 1);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("skips sell orders, NPC orders, closed orders and corp orders", async () => {
  const w = world();
  w.addBuy("1", {bid: false});
  w.addBuy("2", {source: "seed"});
  w.addBuy("3", {state: "cancelled"});
  w.addBuy("4", {corp: true});
  const result = await w.build().tick();
  assert.equal(result.evaluated, 0);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("type filters apply", async () => {
  const w = world();
  w.addBuy("1", {type: 34});
  w.addBuy("2", {type: 35});
  assert.equal((await w.build({excludeTypeIDs: [34]}).tick()).evaluated, 1);
  assert.equal((await w.build({onlyTypeIDs: [99]}).tick()).evaluated, 0);
});

test("dry run never places an order", async () => {
  const w = world();
  w.addBuy("1");
  const result = await w.build({dryRun: true}).tick();
  assert.equal(result.fills, 0);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("escrow record is restored when EveJS matched nothing", async () => {
  const w = world({hookMatches: false});
  w.addBuy("1");
  const before = {...w.escrow.get("1")};
  const result = await w.build().tick();
  assert.equal(result.fills, 0);
  assert.deepEqual(w.escrow.get("1"), before);
  assert.equal([...w.orders.values()].filter((o) => !o.bid && o.state === "open").length, 0);
});

test("refuses to trade when the EveJS hook is missing", async () => {
  const w = world();
  w.addBuy("1");
  delete w.hooks.applyBuyOrderCrossingAfterModify;
  const result = await w.build().tick();
  assert.equal(result.state, "unavailable");
  assert.match(result.problems.join(" "), /applyBuyOrderCrossingAfterModify was not found/);
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("refuses to trade when EveJS has no seeded sell settlement", async () => {
  const w = world({seedSellSupported: false});
  w.addBuy("1");
  const result = await w.build().tick();
  assert.equal(result.state, "unavailable");
  assert.ok(!w.daemon.calls.includes("PlaceOrder"));
});

test("leftover temporary orders from a crash are cancelled on the next tick", async () => {
  const w = world();
  w.orders.set("77", {id: "77", owner: 0, corp: false, state: "open", source: "player", price: 5, remaining: 3, type: 34, bid: false, minVolume: 1});
  const engine = w.build({}, {state: {temporaryOrderIDs: ["77"], totals: {fills: 0, units: 0, isk: 0}}});
  await engine.tick();
  assert.equal(w.orders.get("77").state, "cancelled");
  assert.deepEqual(w.saved().temporaryOrderIDs, []);
});

test("bridge rewrites only this mod's own sell rows", async () => {
  const ids = new Set(["5"]);
  const call = createBridgedCall(async () => ({
    sells: [{order_id: "5", source: "player"}, {order_id: "6", source: "player"}],
    buys: [{order_id: "5", source: "player"}],
  }), ids);
  const book = await call("GetOrders", {});
  assert.deepEqual(book.sells.map((r) => r.source), ["seed", "player"]);
  assert.equal(book.buys[0].source, "player");
});

test("price check off gives lowball bids the flat chance without a reference", async () => {
  const w = world();
  w.addBuy("1", {price: 0.01});
  const result = await w.build({priceCheck: false}, {reference: 0}).tick();
  assert.equal(result.fills, 1);
  assert.equal(result.noReference, 0);
});

const MIN = 60000;
const offlineOn = {offlineCatchUp: {enabled: true, maxHours: 24, checksPerTick: 3}};
const stateAt = (lastTickAtMs, pending = 0) => ({temporaryOrderIDs: [], totals: {fills: 0, units: 0, isk: 0}, lastTickAtMs, pendingCatchUpChecks: pending});

test("offline catch-up is off by default", async () => {
  const w = world();
  w.addBuy("1");
  const result = await w.build({}, {random: () => 0.9, now: () => 100 * 60 * MIN, state: stateAt(1)}).tick();
  assert.equal(result.offlineChecks, 0);
  assert.equal(w.saved().pendingCatchUpChecks, 0);
});

test("missed checks are counted once per start and replayed a few per tick", async () => {
  const w = world();
  w.addBuy("1");
  let clock = 1000 + 150 * MIN; // 150 min offline = 10 intervals; this check covers one
  const engine = w.build(offlineOn, {random: () => 0.9, now: () => clock, state: stateAt(1000)});
  const first = await engine.tick();
  assert.equal(first.offlineChecks, 3);
  assert.equal(first.offlinePending, 6);
  assert.equal(first.rolled, 4, "1 live check + 3 replayed");
  clock += 15 * MIN;
  const second = await engine.tick();
  assert.equal(second.offlineChecks, 3);
  assert.equal(second.offlinePending, 3, "running time is not counted as offline again");
  assert.equal(w.saved().pendingCatchUpChecks, 3);
  assert.equal(w.saved().lastTickAtMs, clock);
});

test("catch-up is capped at maxHours and survives a restart", async () => {
  const w = world();
  w.addBuy("1");
  const clock = 1000 + 30 * 24 * 60 * MIN; // a month offline
  const first = await w.build(offlineOn, {random: () => 0.9, now: () => clock, state: stateAt(1000)}).tick();
  assert.equal(first.offlineChecks + first.offlinePending, 95, "24 h of 15 min checks, minus the live one");
  const restarted = await w.build(offlineOn, {random: () => 0.9, now: () => clock + MIN}).tick();
  assert.equal(restarted.offlinePending, 89, "queue carried over, no new gap added");
});

test("replayed checks fill orders and say so", async () => {
  const w = world();
  w.addBuy("1");
  const result = await w.build(offlineOn, {random: () => 0, now: () => 1000 + 60 * MIN, state: stateAt(1000)}).tick();
  assert.equal(result.offlineChecks, 3);
  assert.equal(result.fills, 4);
  assert.equal(result.offlineFills, 3);
  assert.equal(w.orders.get("1").remaining, 996);
});

test("a fill is written to the sales log and the order's statistics", async () => {
  const w = world();
  w.addBuy("1");
  w.escrow.get("1").ownerId = 90000042; // the placing character
  let n = 0;
  const engine = w.build({}, {random: () => [0.1, 0.999999][n++] ?? 0.9, now: () => 5000});
  await engine.tick();
  const [entry] = engine.activity({characterID: 90000042});
  assert.equal(entry.orderID, "1");
  assert.equal(entry.quantity, 99);
  assert.equal(entry.isk, 9900);
  assert.equal(entry.remainingAfter, 901);
  assert.equal(entry.referencePrice, 100);
  assert.equal(Math.round(entry.chancePercent), 35);
  assert.deepEqual(engine.activity({characterID: 1}), [], "other characters do not see it");
  assert.equal(engine.orderStats("1").units, 99);
  assert.equal(w.saved().activity.length, 1, "persisted");
});

test("assess explains why an order will or will not fill", () => {
  const w = world();
  const engine = w.build();
  const order = {price: 100, remaining: 1000, minVolume: 1, typeID: 34, isCorp: false};
  const fair = engine.assess(order, {price: 100, source: "eveAverage"});
  assert.equal(fair.reason, "eligible");
  assert.equal(fair.eligible, true);
  assert.equal(Math.round(fair.chancePercent), 35);
  assert.equal(fair.pricePercent, 100);
  assert.deepEqual([fair.minBatch, fair.maxBatch], [1, 99]);
  assert.ok(Math.abs(fair.expectedChecks - 1 / 0.35) < 1e-9);
  assert.equal(engine.assess({...order, price: 50}, {price: 100}).reason, "lowball");
  assert.equal(engine.assess(order, null).reason, "no_reference");
  assert.equal(engine.assess({...order, isCorp: true}, {price: 100}).reason, "corporation");
  engine.setConfig(normalizeConfig({enabled: false}));
  const paused = engine.assess(order, {price: 100});
  assert.equal(paused.reason, "disabled");
  assert.equal(paused.eligible, false);
  assert.ok(paused.chancePercent > 0, "the chance it would have is still shown");
  engine.setConfig(normalizeConfig({excludeTypeIDs: [34]}));
  assert.equal(engine.assess(order, {price: 100}).reason, "excluded_type");
});

test("a paused engine touches nothing", async () => {
  const w = world();
  w.addBuy("1");
  const engine = w.build({enabled: false}, {random: () => 0});
  const result = await engine.tick();
  assert.equal(result.state, "disabled");
  assert.deepEqual(w.daemon.calls, []);
});

test("preview shows a fair price even with the price check off", async () => {
  const w = world();
  const engine = w.build({priceCheck: false}, {reference: 120});
  const preview = await engine.preview({price: 60, remaining: 10, minVolume: 1, typeID: 34, regionID: 1});
  assert.equal(preview.referencePrice, 120);
  assert.equal(preview.pricePercent, 50);
  assert.equal(preview.reason, "eligible", "flat chance applies");
  assert.equal(Math.round(preview.chancePercent), 35);
});

test("buy orders in a structure fill: the matcher gets the buyer's session (EveJS 261126.2)", async () => {
  const w = world({matcher: true});
  w.addBuy("1", {station: w.STRUCTURE});
  w.escrow.get("1").ownerId = 90000042;
  const sessions = [];
  let n = 0;
  const engine = w.build({}, {
    random: () => [0.1, 0.999999][n++] ?? 0.9,
    sessionFor: (id) => { sessions.push(id); return {charid: id, characterID: id}; },
  });
  const result = await engine.tick();
  assert.equal(result.fills, 1);
  assert.equal(result.unmatched, 0);
  assert.equal(w.orders.get("1").remaining, 901);
  assert.deepEqual(sessions, [90000042], "session of the character who placed the order");
  const [call] = w.matcherCalls;
  assert.equal(call.chargeBuyerWallet, false, "already paid from escrow");
  assert.equal(call.crossingOrderID, "1");
  assert.equal(call.requestedQuantity, 99);
  assert.equal(call.currentStationID, w.STRUCTURE);
  assert.equal(call.buyerCharacterID, 90000042);
  assert.deepEqual(w.placements[0].station_metadata, {station_id: w.STRUCTURE, region_id: 10000002});
});

test("the old session-less route cannot fill a structure order, and says so", async () => {
  const w = world(); // no matcher exposed: falls back to the after-modify hook
  w.addBuy("1", {station: w.STRUCTURE});
  const before = {...w.escrow.get("1")};
  const result = await w.build({}, {random: () => 0}).tick();
  assert.equal(result.fills, 0);
  assert.equal(result.unmatched, 1);
  assert.ok(w.logged.some((line) => /did not fill a winning roll/.test(line)), "a winning roll that fails is logged");
  assert.deepEqual(w.escrow.get("1"), before, "escrow put back");
  assert.equal([...w.orders.values()].filter((o) => !o.bid && o.state === "open").length, 0);
});

test("catch-up checks wait while there is no order to roll on", async () => {
  const w = world();
  const engine = w.build(offlineOn, {random: () => 0.9, now: () => 1000 + 60 * MIN, state: stateAt(1000)});
  const empty = await engine.tick();
  assert.equal(empty.offlineChecks, 0);
  assert.equal(empty.offlinePending, 3, "queue kept");
  w.addBuy("1");
  const later = await engine.tick();
  assert.equal(later.offlineChecks, 3);
  assert.equal(later.orders, 1, "orders counts the live check only");
  assert.equal(later.rolled, 4);
});

test("first run ever and dry run replay nothing", async () => {
  const w = world();
  w.addBuy("1");
  assert.equal((await w.build(offlineOn, {random: () => 0.9, now: () => 9e9}).tick()).offlinePending, 0);
  const dry = await w.build({...offlineOn, dryRun: true}, {random: () => 0.9, now: () => 1000 + 60 * MIN, state: stateAt(1000)}).tick();
  assert.equal(dry.offlineChecks, 0);
  assert.equal(dry.offlinePending, 3);
});
