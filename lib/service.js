"use strict";

// Thin EveJS-facing wrapper: resolves server modules, owns the timers, and
// hands everything to SellerEngine. Required only after serviceManager loads.
const path = require("node:path");

const EVEJS_ROOT = path.resolve(process.env.EVEJS_ROOT || path.resolve(__dirname, "..", "..", ".."));
const serverPath = (...segments) => path.join(EVEJS_ROOT, "server", "src", ...segments);

const BaseService = require(serverPath("services", "baseService"));
const {marketDaemonClient} = require(serverPath("services", "market", "marketDaemonClient"));
const {loadConfig} = require("./config");
const {createStateStore} = require("./state");
const {ReferencePrices} = require("./pricing");
const {INTERNALS_KEY, MOD_ID, SellerEngine, createBridgedCall} = require("./engine");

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

const BRIDGE_INSTALLED = Symbol.for("evejs.npcMarketSellers.marketBridgeInstalled");

class NpcMarketSellersService extends BaseService {
  constructor() {
    super(MOD_ID);
    const log = resolveLogger();
    this._config = loadConfig();
    this._ticker = null;
    this._startupTimer = null;
    this._engine = null;
    if (this._config.loadError) {
      log.warn(`[${MOD_ID}] disabled, config could not be read: ${this._config.loadError}`);
      return;
    }
    if (!this._config.enabled) {
      log.info(`[${MOD_ID}] disabled in config/sellers.json`);
      return;
    }

    this._log = log;
    this._startupTimer = setTimeout(() => {
      this._startupTimer = null;
      void this.runOnce();
    }, this._config.initialDelayMs);
    this._startupTimer.unref?.();
    this._ticker = setInterval(() => void this.runOnce(), this._config.tickIntervalMs);
    this._ticker.unref?.();
  }

  // The engine is built on the first check, not at registration: this service
  // is created while EveJS is still assembling its own services, and the
  // market modules should be loaded by EveJS first, in its own order.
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
    try {
      return await this._ensureEngine().tick();
    } catch (error) {
      this._log.warn(`[${MOD_ID}] check failed: ${String(error && error.message || error)}`);
      return {state: "error"};
    }
  }

  stop() {
    if (this._startupTimer) clearTimeout(this._startupTimer);
    if (this._ticker) clearInterval(this._ticker);
    this._startupTimer = null;
    this._ticker = null;
    return true;
  }

  getStatus() {
    return {
      enabled: this._config.enabled,
      dryRun: this._config.dryRun,
      ...(this._engine ? this._engine.lastStatus : {state: this._ticker ? "waiting for first check" : "disabled"}),
    };
  }
}

module.exports = NpcMarketSellersService;
