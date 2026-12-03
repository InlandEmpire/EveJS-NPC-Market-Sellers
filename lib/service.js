"use strict";

// Thin EveJS-facing wrapper: resolves server modules, owns the timer and the
// settings file, and hands everything to SellerEngine. Required only after
// serviceManager loads.
const fs = require("node:fs");
const path = require("node:path");

const EVEJS_ROOT = path.resolve(process.env.EVEJS_ROOT || path.resolve(__dirname, "..", "..", ".."));
const serverPath = (...segments) => path.join(EVEJS_ROOT, "server", "src", ...segments);

const BaseService = require(serverPath("services", "baseService"));
const {marketDaemonClient} = require(serverPath("services", "market", "marketDaemonClient"));
const {CONFIG_PATH, loadConfig} = require("./config");
const {createStateStore} = require("./state");
const {ReferencePrices} = require("./pricing");
const {runtime} = require("./runtime");
const {INTERNALS_KEY, MOD_ID, SellerEngine, createBridgedCall, normalizeOrder} = require("./engine");

function optionalRequire(file) {
  try {
    return require(file);
  } catch (error) {
    return null;
  }
}

function resolveLogger() {
  const logger = optionalRequire(serverPath("utils", "logger"));
  return logger && typeof logger.info === "function" && typeof logger.warn === "function" ? logger : console;
}

function resolveDataDirectory() {
  const dataRoot = optionalRequire(serverPath("config", "dataRoot"));
  if (dataRoot && typeof dataRoot.resolveDataRootPath === "function") {
    try {
      return dataRoot.resolveDataRootPath("gameStore", MOD_ID);
    } catch (error) { /* fall through to the mod folder */ }
  }
  return path.join(__dirname, "..", "_state");
}

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    return "missing";
  }
}

const BRIDGE_INSTALLED = Symbol.for("evejs.npcMarketSellers.marketBridgeInstalled");

class NpcMarketSellersService extends BaseService {
  constructor({configPath = CONFIG_PATH} = {}) {
    super(MOD_ID);
    this._log = resolveLogger();
    this.configPath = configPath;
    this._config = loadConfig(configPath);
    this._configStamp = fileStamp(configPath);
    this._configWarning = "";
    this._timer = null;
    this._nextTickAtMs = 0;
    this._engine = null;
    this._running = null;
    runtime().service = this;
    if (this._config.loadError) {
      this._log.warn(`[${MOD_ID}] disabled, config could not be read: ${this._config.loadError}`);
    } else if (!this._config.enabled) {
      this._log.info(`[${MOD_ID}] disabled in config/sellers.json (can be switched on in game: Mods -> NPC Market Sellers)`);
    }
    this._arm(this._config.initialDelayMs);
  }

  _arm(delayMs) {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._nextTickAtMs = 0;
    if (!this._config.enabled || this._stopped) return;
    const delay = Math.max(1000, Number(delayMs) || this._config.tickIntervalMs);
    this._nextTickAtMs = Date.now() + delay;
    this._timer = setTimeout(async () => {
      this._timer = null;
      await this.runOnce();
      if (!this._timer) this._arm(this._config.tickIntervalMs);
    }, delay);
    this._timer.unref?.();
  }

  // Picks up edits made by the Launcher's Configure form or a text editor.
  maybeReloadConfig() {
    if (fileStamp(this.configPath) !== this._configStamp) this.reloadConfig("settings file changed");
  }

  reloadConfig(reason = "") {
    const previous = this._config;
    const next = loadConfig(this.configPath);
    this._configStamp = fileStamp(this.configPath);
    if (next.loadError) {
      // Keep trading by the last good settings rather than stopping because
      // of a typo; the window shows the problem.
      this._configWarning = `settings file has an error, still using the previous settings: ${next.loadError}`;
      this._log.warn(`[${MOD_ID}] ${this._configWarning}`);
      return previous;
    }
    this._configWarning = "";
    this._config = next;
    if (this._engine) this._engine.setConfig(next);
    this._log.info(
      `[${MOD_ID}] settings reloaded${reason ? ` (${reason})` : ""}: ` +
      `${next.enabled ? "active" : "paused"}${next.dryRun ? ", dry run" : ""}, ` +
      `check every ${next.tickIntervalMs / 60000} min`,
    );
    if (!next.enabled) {
      this._arm(0); // clears the timer
    } else if (!previous.enabled || !this._timer) {
      this._arm(Math.min(next.initialDelayMs, next.tickIntervalMs));
    } else if (previous.tickIntervalMs !== next.tickIntervalMs) {
      const left = Math.max(1000, this._nextTickAtMs - Date.now());
      this._arm(Math.min(left, next.tickIntervalMs));
    }
    return next;
  }

  // The engine is built on first use, not at registration: this service is
  // created while EveJS is still assembling its own services, and the market
  // modules should be loaded by EveJS first, in its own order.
  _ensureEngine() {
    if (this._engine) return this._engine;
    const proxy = optionalRequire(serverPath("services", "market", "marketProxyService"));
    const dataDirectory = resolveDataDirectory();
    this._engine = new SellerEngine({
      config: this._config,
      daemon: marketDaemonClient,
      escrowState: optionalRequire(serverPath("services", "market", "marketEscrowState")),
      internals: proxy ? proxy[INTERNALS_KEY] || null : null,
      stateStore: createStateStore(path.join(dataDirectory, "state.json")),
      prices: new ReferencePrices({
        config: this._config,
        daemon: marketDaemonClient,
        cachePath: path.join(dataDirectory, "eve-average-prices.json"),
        log: this._log,
      }),
      log: this._log,
      sessionFor: (characterID) => this.buyerSession(characterID),
    });
    if (!marketDaemonClient[BRIDGE_INSTALLED]) {
      marketDaemonClient.call = createBridgedCall(
        marketDaemonClient.call.bind(marketDaemonClient),
        this._engine.temporaryOrderIDs,
      );
      marketDaemonClient[BRIDGE_INSTALLED] = true;
    }
    return this._engine;
  }

  async runOnce() {
    if (this._running) return this._running;
    this._running = (async () => {
      try {
        this.maybeReloadConfig();
        return await this._ensureEngine().tick();
      } catch (error) {
        this._log.warn(`[${MOD_ID}] check failed: ${String(error && error.message || error)}`);
        return {state: "error", error: String(error && error.message || error)};
      } finally {
        this._running = null;
      }
    })();
    return this._running;
  }

  // The session EveJS checks structure market access against when it matches
  // a buy order. Read only: EveJS uses it to decide whether the buyer may use
  // the structure's market, nothing else in the match touches it.
  buyerSession(characterID) {
    const id = Number(characterID);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const registry = optionalRequire(serverPath("services", "chat", "sessionRegistry"));
    try {
      const live = registry && typeof registry.findSessionByCharacterID === "function"
        ? registry.findSessionByCharacterID(id)
        : null;
      if (live) return live;
    } catch (error) { /* fall back to a stand-in */ }
    let record = null;
    const characters = optionalRequire(serverPath("services", "character", "characterState"));
    try {
      record = characters && typeof characters.peekCharacterRecord === "function"
        ? characters.peekCharacterRecord(id)
        : null;
    } catch (error) {
      record = null;
    }
    const corporationID = Number(record && record.corporationID) || 0;
    const allianceID = Number(record && record.allianceID) || 0;
    return {
      characterID: id,
      charid: id,
      ...(corporationID ? {corporationID, corpid: corporationID} : {}),
      ...(allianceID ? {allianceID, allianceid: allianceID} : {}),
    };
  }

  // ---- used by the in-game window (lib/rpc.js) ----

  async listBuyOrders(characterID) {
    const result = await marketDaemonClient.call("GetCharOrders", {owner_id: characterID, is_corp: false});
    return (Array.isArray(result) ? result : [])
      .map(normalizeOrder)
      .filter((order) => order && order.bid && order.state === "open" && order.remaining > 0);
  }

  preview(order) {
    return this._ensureEngine().preview(order);
  }

  orderStats(orderID) {
    return this._ensureEngine().orderStats(orderID);
  }

  hasPendingSaga(orderID) {
    return this._ensureEngine().hasPendingSaga(orderID);
  }

  activity(options) {
    return this._ensureEngine().activity(options);
  }

  totals() {
    return this._ensureEngine().totals();
  }

  resolveRegion(stationID, fallbackRegionID = 0) {
    const fallback = Number.isSafeInteger(fallbackRegionID) && fallbackRegionID > 0 ? fallbackRegionID : 0;
    if (!(stationID > 0)) return fallback;
    const stations = optionalRequire(serverPath("services", "_shared", "stationStaticData"));
    try {
      const record = stations && typeof stations.getStationRecord === "function"
        ? stations.getStationRecord({regionID: fallback || undefined}, stationID)
        : null;
      const region = Number(record && record.regionID);
      return Number.isSafeInteger(region) && region > 0 ? region : fallback;
    } catch (error) {
      return fallback;
    }
  }

  status() {
    const config = this._config;
    const engine = this._engine;
    return {
      serverNowMs: Date.now(),
      enabled: config.enabled,
      dryRun: config.dryRun,
      priceCheck: config.priceCheck,
      referenceSource: config.reference.source,
      tickIntervalMs: config.tickIntervalMs,
      chanceAtReference: config.chanceAtReference,
      fullChancePriceRatio: config.fullChancePriceRatio,
      minimumPriceRatio: config.minimumPriceRatio,
      includeCorporationOrders: config.includeCorporationOrders,
      offlineCatchUp: config.offlineCatchUp.enabled,
      nextTickAtMs: this._nextTickAtMs,
      checking: Boolean(this._running),
      loadError: config.loadError || "",
      configWarning: this._configWarning,
      ...(engine ? engine.status() : {state: config.enabled ? "waiting for first check" : "disabled"}),
    };
  }

  stop() {
    this._stopped = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._nextTickAtMs = 0;
    if (runtime().service === this) runtime().service = null;
    return true;
  }

  getStatus() {
    return this.status();
  }
}

module.exports = NpcMarketSellersService;
