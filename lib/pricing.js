"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {positive} = require("./policy");

// Reference ("fair") prices for the bid check.
//   eveAverage: CCP's public EVE-wide average price per type (ESI, no login).
//   local:      cheapest open sell order for the type in the order's region.
//   auto:       eveAverage, falling back to local when ESI has no price.
// When no source has a price the caller skips the order; nothing is invented.
class ReferencePrices {
  constructor({config, daemon, cachePath, fetchImpl, now = Date.now, log = console}) {
    this._config = config;
    this._daemon = daemon;
    this._cachePath = cachePath;
    this._fetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
    this._now = now;
    this._log = log;
    this._averages = null; // Map(typeID -> price)
    this._fetchedAtMs = 0;
    this._lastFailureAtMs = 0;
  }

  setConfig(config) {
    this._config = config;
  }

  // Short-lived memo of local best asks, so opening the window with many
  // orders for one item does not ask the market daemon once per order.
  async _memoLocal(regionID, typeID, ignoreOrderIDs) {
    const key = `${regionID}:${typeID}`;
    const now = this._now();
    this._localMemo = this._localMemo || new Map();
    const hit = this._localMemo.get(key);
    if (hit && now - hit.at < 30000) return hit.price;
    const price = await this._localBestAsk(regionID, typeID, ignoreOrderIDs);
    if (this._localMemo.size > 2000) this._localMemo.clear();
    this._localMemo.set(key, {at: now, price});
    return price;
  }

  _loadCacheFile() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this._cachePath, "utf8"));
      if (!parsed || typeof parsed.prices !== "object") return false;
      this._averages = new Map(Object.entries(parsed.prices).map(([id, price]) => [Number(id), Number(price)]));
      this._fetchedAtMs = Number(parsed.fetchedAtMs) || 0;
      return true;
    } catch (error) {
      return false;
    }
  }

  _saveCacheFile() {
    try {
      fs.mkdirSync(path.dirname(this._cachePath), {recursive: true});
      fs.writeFileSync(this._cachePath, JSON.stringify({
        fetchedAtMs: this._fetchedAtMs,
        prices: Object.fromEntries(this._averages),
      }));
    } catch (error) {
      this._log.warn(`[npcMarketSellers] could not save price cache: ${String(error && error.message || error)}`);
    }
  }

  async _refreshAverages() {
    if (!this._averages && this._cachePath) this._loadCacheFile();
    const now = this._now();
    const fresh = this._averages && now - this._fetchedAtMs < this._config.reference.cacheMs;
    // After a failed download keep using stale prices and retry in 15 minutes.
    const backingOff = now - this._lastFailureAtMs < 15 * 60000;
    if (fresh || backingOff || !this._fetch) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this._config.reference.timeoutMs);
      let rows;
      try {
        const response = await this._fetch(this._config.reference.esiPricesUrl, {
          signal: controller.signal,
          headers: {accept: "application/json"},
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        rows = await response.json();
      } finally {
        clearTimeout(timer);
      }
      if (!Array.isArray(rows) || rows.length === 0) throw new Error("empty price list");
      const averages = new Map();
      for (const row of rows) {
        const typeID = positive(row && row.type_id);
        const price = positive(row && row.average_price);
        if (typeID && price) averages.set(typeID, price);
      }
      if (averages.size === 0) throw new Error("no average prices in response");
      this._averages = averages;
      this._fetchedAtMs = now;
      if (this._cachePath) this._saveCacheFile();
    } catch (error) {
      this._lastFailureAtMs = now;
      this._log.warn(
        `[npcMarketSellers] EVE average price download failed ` +
        `(${String(error && error.message || error)}); ` +
        (this._averages ? "using cached prices" : "no cached prices available"),
      );
    }
  }

  async _eveAverage(typeID) {
    await this._refreshAverages();
    return this._averages ? positive(this._averages.get(Number(typeID))) : 0;
  }

  async _localBestAsk(regionID, typeID, ignoreOrderIDs) {
    if (!positive(regionID)) return 0;
    const book = await this._daemon.call("GetOrders", {region_id: regionID, type_id: typeID});
    let best = 0;
    for (const order of Array.isArray(book && book.sells) ? book.sells : []) {
      if (ignoreOrderIDs && ignoreOrderIDs.has(String(order && order.order_id))) continue;
      const price = positive(order && order.price);
      if (!price || !positive(order && order.vol_remaining)) continue;
      if (!best || price < best) best = price;
    }
    return best;
  }

  // Returns {price, source} or null. `memo` lets display-only callers reuse a
  // local price looked up in the last 30 seconds; the tick always asks fresh.
  async reference({typeID, regionID, ignoreOrderIDs, memo = false}) {
    const mode = this._config.reference.source;
    if (mode !== "local") {
      const average = await this._eveAverage(typeID);
      if (average) return {price: average, source: "eveAverage"};
      if (mode === "eveAverage") return null;
    }
    const ask = memo
      ? await this._memoLocal(regionID, typeID, ignoreOrderIDs)
      : await this._localBestAsk(regionID, typeID, ignoreOrderIDs);
    return ask ? {price: ask, source: "local"} : null;
  }
}

module.exports = {ReferencePrices};
