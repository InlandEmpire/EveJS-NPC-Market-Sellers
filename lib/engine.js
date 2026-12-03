"use strict";

const {batchQuantity, batchRange, fillChance, positive} = require("./policy");
const {cleanActivity} = require("./state");

const MOD_ID = "npcMarketSellers";
const NPC_OWNER_ID = 0;
// EveJS 261115.2 knows two kinds of sell order: "player" (items held in
// escrow) and "seed" (NPC stock, items created on delivery).
const SEED_SOURCE = "seed";
const PLAYER_SOURCE = "player";
const BUY_HOOK = "applyBuyOrderCrossingAfterModify";
// Where the loader publishes the market functions EveJS keeps private.
const INTERNALS_KEY = Symbol.for("evejs.npcMarketSellers.internals");

function orderID(value) {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) && BigInt(text) > 0n ? text : "";
}

// The daemon answers GetOrder with {order_id, owner_id, is_corp, state, source,
// row: {...}}. Accept a flat shape too and always produce both views.
function normalizeOrder(response) {
  if (!response || typeof response !== "object") return null;
  const row = {...(response.row && typeof response.row === "object" ? response.row : response)};
  const id = orderID(response.order_id ?? row.order_id);
  if (!id) return null;
  return {
    orderID: id,
    ownerID: positive(response.owner_id ?? row.owner_id),
    isCorp: Boolean(response.is_corp ?? row.is_corp),
    state: String(response.state ?? row.state ?? "open").toLowerCase(),
    source: String(response.source ?? row.source ?? "").toLowerCase(),
    bid: Boolean(row.bid),
    price: positive(row.price),
    remaining: Math.floor(positive(row.vol_remaining)),
    minVolume: Math.max(1, Math.floor(positive(row.min_volume, 1))),
    typeID: positive(row.type_id),
    stationID: positive(row.station_id),
    regionID: positive(row.region_id),
    entered: Math.floor(positive(row.vol_entered)),
    issuedAt: String(row.issued_at ?? ""),
    durationDays: Number(row.duration_days ?? row.duration) || 0,
    raw: response,
    row,
  };
}

function shuffle(list, random) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

// All market logic lives here with injected dependencies so it runs under
// plain `node --test` without an EveJS installation.
class SellerEngine {
  constructor({
    config, daemon, escrowState, internals,
    stateStore, prices, log = console, random = Math.random, now = Date.now,
    sessionFor = null,
  }) {
    this._config = config;
    // Returns a session for the buying character (live if online, otherwise a
    // minimal stand-in). EveJS checks structure market access against it.
    this._sessionFor = typeof sessionFor === "function" ? sessionFor : null;
    this._daemon = daemon;
    this._escrow = escrowState;
    this._internals = internals;
    this._stateStore = stateStore;
    this._state = stateStore.load();
    this._prices = prices;
    this._log = log;
    this._random = random;
    this._now = now;
    this._running = false;
    this._gapCounted = false;
    this._selfCheckLogged = "";
    // IDs of this mod's temporary sell orders; the loader's GetOrders bridge
    // reads this set.
    this.temporaryOrderIDs = new Set(this._state.temporaryOrderIDs);
    this.lastStatus = {state: "created"};
    this.selfCheckProblems = null; // null until the first check ran
  }

  get config() {
    return this._config;
  }

  // New settings apply from the next check on; nothing already rolled changes.
  setConfig(config) {
    this._config = config;
    if (this._prices && typeof this._prices.setConfig === "function") this._prices.setConfig(config);
  }

  // Decides one buy order's odds. `reference` is {price, source} or null.
  // Pure apart from reading config, so the window and the tick agree.
  assess(order, reference) {
    const config = this._config;
    const result = {
      referencePrice: reference ? reference.price : null,
      referenceSource: reference ? reference.source : null,
      pricePercent: reference && reference.price ? (order.price / reference.price) * 100 : null,
      chance: 0,
      reason: "eligible",
      eligible: false,
      minBatch: 0,
      maxBatch: 0,
      expectedChecks: null,
    };
    if (order.isCorp && !config.includeCorporationOrders) result.reason = "corporation";
    else if (!this._eligibleType(order.typeID)) result.reason = "excluded_type";
    else if (config.priceCheck && !reference) result.reason = "no_reference";
    else {
      result.chance = config.priceCheck
        ? fillChance(order.price, reference.price, config)
        : config.chanceAtReference;
      if (!(result.chance > 0)) result.reason = config.priceCheck ? "lowball" : "zero_chance";
    }
    if (result.reason === "eligible") {
      const range = batchRange(order.remaining, order.minVolume, config);
      result.minBatch = range.min;
      result.maxBatch = range.max;
      result.expectedChecks = result.chance > 0 ? 1 / result.chance : null;
      result.eligible = config.enabled;
      if (!config.enabled) result.reason = "disabled";
    }
    result.chancePercent = result.chance * 100;
    return result;
  }

  // Preview for the window: always looks up a fair price for display, even
  // with the price check off.
  async preview(order) {
    let reference = null;
    try {
      reference = await this._prices.reference({
        typeID: order.typeID,
        regionID: order.regionID,
        ignoreOrderIDs: this.temporaryOrderIDs,
        memo: true,
      });
    } catch (error) {
      reference = null;
    }
    return this.assess(order, reference);
  }

  orderStats(id) {
    const stats = this._state.orderStats && this._state.orderStats[String(id)];
    return stats ? {...stats} : null;
  }

  activity({characterID = 0, limit = 200} = {}) {
    const list = cleanActivity(this._state.activity, this._now());
    const own = characterID ? list.filter((entry) => Number(entry.characterID) === Number(characterID)) : list;
    return own.slice(-Math.max(1, limit)).reverse();
  }

  totals() {
    return {...(this._state.totals || {fills: 0, units: 0, isk: 0})};
  }

  status() {
    return {
      ...this.lastStatus,
      lastTickAtMs: Number(this._state.lastTickAtMs) || 0,
      pendingCatchUpChecks: Number(this._state.pendingCatchUpChecks) || 0,
      selfCheckOk: this.selfCheckProblems ? this.selfCheckProblems.length === 0 : null,
      problems: this.selfCheckProblems || [],
      totals: this.totals(),
    };
  }

  _recordFill(order, filled, reference, chance, offline, escrowBefore) {
    const at = this._now();
    const characterID = positive(escrowBefore && escrowBefore.ownerId, order.ownerID);
    const entry = {
      at,
      kind: "fill",
      orderID: order.orderID,
      characterID,
      typeID: order.typeID,
      stationID: order.stationID,
      quantity: filled,
      price: order.price,
      isk: filled * order.price,
      remainingAfter: Math.max(0, order.remaining - filled),
      referencePrice: reference ? reference.price : null,
      referenceSource: reference ? reference.source : null,
      chancePercent: chance * 100,
      offline: Boolean(offline),
    };
    this._state.activity = cleanActivity([...(this._state.activity || []), entry], at);
    const stats = this._state.orderStats || (this._state.orderStats = {});
    const previous = stats[order.orderID] || {fills: 0, units: 0, isk: 0};
    stats[order.orderID] = {
      fills: (Number(previous.fills) || 0) + 1,
      units: (Number(previous.units) || 0) + filled,
      isk: (Number(previous.isk) || 0) + filled * order.price,
      lastFillAtMs: at,
    };
  }

  // Order statistics for orders that no longer exist would grow forever.
  _pruneOrderStats(openIDs) {
    const stats = this._state.orderStats || {};
    const cutoff = this._now() - 30 * 24 * 3600000;
    for (const [id, entry] of Object.entries(stats)) {
      if (!openIDs.has(id) && !(Number(entry && entry.lastFillAtMs) > cutoff)) delete stats[id];
    }
  }

  // Refuses to trade unless every EveJS internal this mod leans on is present.
  // Nothing here writes; a failed check leaves the market untouched.
  async selfCheck() {
    const problems = [];
    const internals = this._internals;
    if (!internals || typeof internals[BUY_HOOK] !== "function") {
      problems.push(`EveJS market function ${BUY_HOOK} was not found (unsupported EveJS build, or the loader did not run before the market service loaded)`);
    }
    if (internals && internals.seedSellSupported !== true) {
      problems.push("this EveJS build has no seeded sell-order settlement");
    }
    for (const name of ["listEscrowRecords", "getEscrowRecord", "putEscrowRecordDurable"]) {
      if (!this._escrow || typeof this._escrow[name] !== "function") {
        problems.push(`marketEscrowState.${name} is missing`);
      }
    }
    try {
      await this._daemon.call("Health", {});
    } catch (error) {
      problems.push(`market daemon not reachable: ${String(error && error.message || error)}`);
    }
    return {ok: problems.length === 0, problems};
  }

  // EveJS settles fills as crash-safe "sagas" stored on escrow records. An
  // order named by an unfinished saga must be left alone until EveJS's own
  // recovery completes it.
  _hasPendingSaga(id) {
    return (this._escrow.listEscrowRecords() || []).some((record) => {
      const saga = record && record.pendingFill;
      return Boolean(saga && (String(saga.orderID) === id || String(saga.crossingOrderID) === id));
    });
  }

  hasPendingSaga(id) {
    try {
      return this._hasPendingSaga(String(id));
    } catch (error) {
      return false;
    }
  }

  _persistTemporaryIDs() {
    this._state.temporaryOrderIDs = [...this.temporaryOrderIDs];
    this._stateStore.save(this._state);
  }

  async _cancelIfOpen(id) {
    const current = normalizeOrder(await this._daemon.call("GetOrder", {order_id: id}));
    if (current && current.state === "open" && current.remaining > 0) {
      await this._daemon.call("CancelOrder", {order_id: id});
    }
  }

  // Temporary sell orders left behind by a crash mid-fill.
  async _cleanupLeftovers() {
    for (const id of [...this.temporaryOrderIDs]) {
      try {
        if (this._hasPendingSaga(id)) continue;
        await this._cancelIfOpen(id);
        this.temporaryOrderIDs.delete(id);
      } catch (error) {
        this._log.warn(`[${MOD_ID}] leftover cleanup failed order=${id}: ${String(error && error.message || error)}`);
      }
    }
    this._persistTemporaryIDs();
  }

  _eligibleType(typeID) {
    const {onlyTypeIDs, excludeTypeIDs} = this._config;
    if (excludeTypeIDs.includes(typeID)) return false;
    return onlyTypeIDs.length === 0 || onlyTypeIDs.includes(typeID);
  }

  _candidateOrderIDs() {
    const ids = new Set();
    for (const record of this._escrow.listEscrowRecords() || []) {
      if (!record) continue;
      if (String(record.escrowType ?? "").toLowerCase() !== "buy") continue;
      if (record.pendingFill) continue; // a fill is already in flight
      const id = orderID(record.orderId ?? record.order_id);
      if (id) ids.add(id);
    }
    return [...ids];
  }

  // Sells `quantity` units into one player buy order through EveJS's own
  // settlement code: a short-lived NPC sell order is listed at the bid price
  // in the same station, then EveJS's buy-order crossing routine matches it,
  // delivers the items to the buyer's hangar and consumes the ISK that was
  // already escrowed when the buy order was placed.
  async _fill(order, quantity) {
    const escrowBefore = this._escrow.getEscrowRecord(order.orderID);
    let temporaryID = "";
    let stationMetadata;
    if (typeof this._internals.buildNativeStationMetadata === "function") {
      try {
        stationMetadata = this._internals.buildNativeStationMetadata(order.stationID) || undefined;
      } catch (error) {
        stationMetadata = undefined;
      }
    }
    try {
      const placed = await this._daemon.call("PlaceOrder", {
        ...(stationMetadata ? {station_metadata: stationMetadata} : {}),
        owner_id: NPC_OWNER_ID,
        is_corp: false,
        station_id: order.stationID,
        type_id: order.typeID,
        price: order.price,
        quantity,
        min_volume: 1,
        duration_days: 1,
        range_value: 32767,
        bid: false,
        // Stored as an ordinary order; the GetOrders bridge shows it to
        // EveJS as NPC stock (see createBridgedCall).
        source: PLAYER_SOURCE,
      });
      temporaryID = orderID(placed && placed.order_id);
      if (!temporaryID) throw new Error("market daemon did not return a sell order ID");
      this.temporaryOrderIDs.add(temporaryID);
      this._persistTemporaryIDs();

      // Cap the volume the crossing routine sees so one roll cannot buy more
      // than the batch, even when cheaper real sell orders are in range.
      const limited = {
        ...order.raw,
        order_id: order.orderID,
        owner_id: order.ownerID,
        row: {...order.row, order_id: order.orderID, vol_remaining: quantity},
      };
      await this._cross(order, limited, quantity, escrowBefore);

      const after = normalizeOrder(await this._daemon.call("GetOrder", {order_id: order.orderID}));
      const remainingAfter = after ? after.remaining : order.remaining;
      const filled = Math.max(0, Math.min(order.remaining, order.remaining - remainingAfter));
      if (filled === 0) this._restoreEscrow(order, escrowBefore);
      else this._notifyOwner(order, after, escrowBefore);
      return filled;
    } catch (error) {
      // Only undo the escrow bookkeeping when the daemon confirms nothing was
      // filled; after a real fill EveJS's own record is the correct one.
      try {
        const after = normalizeOrder(await this._daemon.call("GetOrder", {order_id: order.orderID}));
        if (after && after.remaining === order.remaining) this._restoreEscrow(order, escrowBefore);
      } catch (ignored) { /* daemon down: leave records as EveJS wrote them */ }
      throw error;
    } finally {
      if (temporaryID) {
        try {
          // If EveJS left the fill half-done for its recovery job, keep the
          // sell order until that finishes; a later tick removes it.
          if (!this._hasPendingSaga(temporaryID)) {
            await this._cancelIfOpen(temporaryID);
            this.temporaryOrderIDs.delete(temporaryID);
            this._persistTemporaryIDs();
          }
        } catch (error) {
          // Stays in the persisted set and is retried at the next tick/start.
          this._log.warn(`[${MOD_ID}] cleanup failed order=${temporaryID}: ${String(error && error.message || error)}`);
        }
      }
    }
  }

  // Asks EveJS to match the buy order against the sell book (which now holds
  // this mod's temporary NPC order). EveJS 261126.2 hides structure market
  // rows from a match that has no session, and its own after-modify crossing
  // routine passes none, so buy orders in Upwell structures never matched.
  // Calling the matcher directly with the buyer's session fixes that; the
  // arguments are the ones applyBuyOrderCrossingAfterModify itself passes.
  async _cross(order, limited, quantity, escrowBefore) {
    const internals = this._internals;
    if (typeof internals.matchSellOrdersForBuyer !== "function") {
      return internals[BUY_HOOK](null, limited, order.price);
    }
    const buyerCharacterID = positive(escrowBefore && escrowBefore.ownerId, order.ownerID);
    const buyerOwner = escrowBefore && escrowBefore.isCorp
      ? {isCorp: true, id: positive(escrowBefore.walletOwnerId), accountKey: escrowBefore.accountKey}
      : {isCorp: false, id: buyerCharacterID, accountKey: null};
    let session = null;
    if (this._sessionFor) {
      try {
        session = this._sessionFor(buyerCharacterID) || null;
      } catch (error) {
        session = null;
      }
    }
    const range = Number(order.row.range_value);
    return internals.matchSellOrdersForBuyer({
      session,
      buyerCharacterID,
      buyerOwner,
      regionID: order.regionID,
      typeID: order.typeID,
      maxPrice: order.price,
      requestedQuantity: quantity,
      orderRange: Number.isInteger(range) ? range : -1, // -1 = station range
      currentStationID: order.stationID,
      currentSolarSystemID: positive(order.row.solar_system_id),
      chargeBuyerWallet: false, // already paid into escrow when the order was placed
      crossingOrderID: order.orderID,
      crossingOrderPrice: order.price,
      crossingOrderAvailableQuantity: quantity,
    });
  }

  // When nothing matched, the crossing routine rewrites the buy order's escrow
  // record from the volume it was shown, which is this mod's reduced batch
  // size. Put the original record back so the reserved ISK stays correct.
  _restoreEscrow(order, escrowBefore) {
    if (!escrowBefore) return;
    if (this._hasPendingSaga(order.orderID)) return;
    this._escrow.putEscrowRecordDurable(escrowBefore);
  }

  // Tell the buyer's client the order shrank, as EveJS does after its own
  // fills. Cosmetic: a failure here never undoes a completed sale.
  _notifyOwner(order, after, escrowBefore) {
    const internals = this._internals;
    if (typeof internals.notifyOwnOrdersChanged !== "function" || !after) return;
    try {
      const filled = after.state === "filled" || after.remaining <= 0;
      const characterID = positive(escrowBefore && escrowBefore.ownerId, order.ownerID);
      internals.notifyOwnOrdersChanged(
        characterID,
        [{...after.raw, state: filled ? "filled" : after.state, row: {...after.row, vol_remaining: after.remaining}}],
        filled ? internals.reasonFilled : internals.reasonPartial,
        order.isCorp,
      );
    } catch (error) {
      this._log.warn(`[${MOD_ID}] order update notice failed order=${order.orderID}: ${String(error && error.message || error)}`);
    }
  }

  // Checks missed while the server was off. Counted once per server start,
  // from the time of the last completed check, and capped at maxHours. They
  // are replayed a few per tick (see tick), against current prices and the
  // orders that exist now; nothing is back-dated.
  _countMissedChecks() {
    if (this._gapCounted) return;
    this._gapCounted = true;
    const settings = this._config.offlineCatchUp;
    if (!settings.enabled) {
      this._state.pendingCatchUpChecks = 0;
      return;
    }
    const last = Number(this._state.lastTickAtMs) || 0;
    if (!last) return; // first run ever: nothing was missed
    const interval = this._config.tickIntervalMs;
    const gap = Math.min(Math.max(0, this._now() - last), settings.maxMs);
    // The check running right now covers one interval of the gap.
    const missed = Math.max(0, Math.floor(gap / interval) - 1);
    const cap = Math.floor(settings.maxMs / interval);
    const pending = Math.min(cap, (Number(this._state.pendingCatchUpChecks) || 0) + missed);
    this._state.pendingCatchUpChecks = pending;
    if (pending > 0) {
      this._log.info(
        `[${MOD_ID}] offline catch-up: ${pending} missed checks to replay, ` +
        `${settings.checksPerTick} per tick`,
      );
    }
  }

  // One check: every eligible buy order gets one roll.
  async _pass(totals, offline) {
    let fillsThisPass = 0;
    for (const id of shuffle(this._candidateOrderIDs(), this._random)) {
      if (fillsThisPass >= this._config.maxFillsPerTick) break;
      try {
        if (this._hasPendingSaga(id)) continue;
        const order = normalizeOrder(await this._daemon.call("GetOrder", {order_id: id}));
        if (!order || order.state !== "open" || !order.bid || order.source !== PLAYER_SOURCE ||
            order.remaining <= 0 || !order.price || !order.ownerID || !order.stationID || !order.typeID) continue;
        if (order.isCorp && !this._config.includeCorporationOrders) continue;
        if (!this._eligibleType(order.typeID)) continue;
        totals.evaluated += 1;

        // With the price check off every open buy order gets the flat chance.
        const reference = this._config.priceCheck
          ? await this._prices.reference({
            typeID: order.typeID,
            regionID: order.regionID,
            ignoreOrderIDs: this.temporaryOrderIDs,
          })
          : null;
        const assessment = this.assess(order, reference);
        if (assessment.reason === "no_reference") { totals.noReference += 1; continue; }
        if (assessment.reason === "lowball" || assessment.reason === "zero_chance") { totals.lowball += 1; continue; }
        if (assessment.reason !== "eligible") continue;
        const chance = assessment.chance;
        totals.rolled += 1;
        if (this._random() >= chance) continue;

        const quantity = batchQuantity(order.remaining, order.minVolume, this._config, this._random());
        if (quantity <= 0) continue;
        const detail =
          `order=${order.orderID} type=${order.typeID} station=${order.stationID} ` +
          `price=${order.price} reference=${reference ? `${reference.price} (${reference.source})` : "price check off"} ` +
          `chance=${(chance * 100).toFixed(1)}%${offline ? " (offline catch-up)" : ""}`;
        if (this._config.dryRun) {
          this._log.info(`[${MOD_ID}] dry-run would sell ${quantity} of ${order.remaining} ${detail}`);
          continue;
        }
        const escrowBefore = this._escrow.getEscrowRecord(order.orderID);
        const filled = await this._fill(order, quantity);
        if (filled > 0) {
          this._recordFill(order, filled, reference, chance, offline, escrowBefore);
          fillsThisPass += 1;
          totals.fills += 1;
          totals.units += filled;
          totals.isk += filled * order.price;
          if (offline) totals.offlineFills += 1;
          this._log.info(`[${MOD_ID}] NPC sold ${filled} of ${order.remaining} ${detail}`);
        } else {
          // The roll was won but EveJS matched nothing. Never silent again:
          // this is how the structure problem in 1.0.0 went unnoticed.
          totals.unmatched += 1;
          if (totals.unmatched === 1) {
            this._log.warn(
              `[${MOD_ID}] EveJS did not fill a winning roll (first this check): ${detail}. ` +
              "The buy order is unchanged.",
            );
          }
        }
      } catch (error) {
        totals.failed += 1;
        this._log.warn(`[${MOD_ID}] order=${id} failed: ${String(error && error.message || error)}`);
      }
    }
  }

  async tick() {
    if (this._running) return this.lastStatus;
    this._running = true;
    const totals = {
      state: "ok", orders: 0, evaluated: 0, rolled: 0, fills: 0, units: 0, isk: 0, unmatched: 0,
      noReference: 0, lowball: 0, failed: 0, offlineChecks: 0, offlineFills: 0, offlinePending: 0,
    };
    try {
      if (!this._config.enabled) {
        this.lastStatus = {state: "disabled"};
        return this.lastStatus;
      }
      const check = await this.selfCheck();
      this.selfCheckProblems = check.problems;
      if (!check.ok) {
        const message = check.problems.join("; ");
        if (message !== this._selfCheckLogged) {
          this._selfCheckLogged = message;
          this._log.warn(`[${MOD_ID}] inactive, no orders touched: ${message}`);
        }
        this.lastStatus = {state: "unavailable", problems: check.problems};
        return this.lastStatus;
      }
      if (this._selfCheckLogged !== "ok") {
        this._selfCheckLogged = "ok";
        this._log.info(
          `[${MOD_ID}] self-check OK` +
          (this._config.dryRun ? ", DRY RUN: no orders will be filled" : ""),
        );
      }
      await this._cleanupLeftovers();

      this._countMissedChecks();
      await this._pass(totals, false);
      totals.orders = totals.evaluated; // distinct buy orders in the live check
      const liveRolls = totals.rolled;

      // Replay a few missed checks. In a dry run they stay queued, and so they
      // do while no buy order can be rolled on: replaying against nothing
      // would only use them up.
      const replay = this._config.dryRun || liveRolls === 0
        ? 0
        : Math.min(Number(this._state.pendingCatchUpChecks) || 0, this._config.offlineCatchUp.checksPerTick);
      for (let index = 0; index < replay; index += 1) {
        await this._pass(totals, true);
        totals.offlineChecks += 1;
        this._state.pendingCatchUpChecks -= 1;
      }
      totals.offlinePending = Number(this._state.pendingCatchUpChecks) || 0;
      this._state.lastTickAtMs = this._now();

      if (totals.fills > 0) {
        const saved = this._state.totals || {fills: 0, units: 0, isk: 0};
        this._state.totals = {
          fills: (Number(saved.fills) || 0) + totals.fills,
          units: (Number(saved.units) || 0) + totals.units,
          isk: (Number(saved.isk) || 0) + totals.isk,
        };
      }
      this._pruneOrderStats(new Set(this._candidateOrderIDs()));
      this._persistTemporaryIDs(); // also saves the check time, catch-up queue and sales log
      this._log.info(
        `[${MOD_ID}] tick: buyOrders=${totals.orders} rolls=${totals.rolled} fills=${totals.fills} ` +
        `units=${totals.units} unmatched=${totals.unmatched} lowball=${totals.lowball} ` +
        `noReference=${totals.noReference} failed=${totals.failed}` +
        (totals.offlineChecks || totals.offlinePending
          ? ` offlineChecks=${totals.offlineChecks} offlineFills=${totals.offlineFills} offlinePending=${totals.offlinePending}`
          : ""),
      );
      this.lastStatus = totals;
      return totals;
    } catch (error) {
      this._log.warn(`[${MOD_ID}] tick failed: ${String(error && error.message || error)}`);
      this.lastStatus = {state: "error", error: String(error && error.message || error)};
      return this.lastStatus;
    } finally {
      this._running = false;
    }
  }
}

// The temporary sell order is stored by the market daemon as an ordinary
// order with no owner. Shown as-is, EveJS would look for escrowed items that
// an NPC does not have. So market-book responses present this mod's own order
// IDs (and only those) as "seed" stock, which EveJS settles by creating the
// items in the buyer's hangar.
function createBridgedCall(originalCall, temporaryOrderIDs) {
  return async function bridgedCall(method, params, options) {
    const result = await originalCall(method, params, options);
    if (method !== "GetOrders" || !result || typeof result !== "object" ||
        !Array.isArray(result.sells) || temporaryOrderIDs.size === 0) return result;
    return {
      ...result,
      sells: result.sells.map((row) => (
        row && temporaryOrderIDs.has(String(row.order_id)) &&
        String(row.source || "").toLowerCase() === PLAYER_SOURCE
          ? {...row, source: SEED_SOURCE}
          : row
      )),
    };
  };
}

module.exports = {BUY_HOOK, INTERNALS_KEY, MOD_ID, SellerEngine, createBridgedCall, normalizeOrder};
