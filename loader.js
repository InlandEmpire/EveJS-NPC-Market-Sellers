"use strict";

// EveJS Launcher renames this file to loader.js when the mod is enabled and
// preloads it before server/index.js.
const Module = require("node:module");
const path = require("node:path");

const MOD_ID = "npc-market-sellers";
const MOD_VERSION = "1.0.2";
const SERVICE_NAME = "npcMarketSellers";
const EVEJS_ROOT = path.resolve(process.env.EVEJS_ROOT || path.resolve(__dirname, "..", ".."));
const SERVICE_MANAGER_SUFFIX = `${path.sep}server${path.sep}src${path.sep}services${path.sep}serviceManager.js`;
const INSTALLED = Symbol.for("evejs.npcMarketSellers.loaderInstalled");

const MARKET_PROXY_SUFFIX = "/server/src/services/market/marketProxyService.js";
const INTERNALS_KEY = 'Symbol.for("evejs.npcMarketSellers.internals")';
const COMPILE_PATCHED = Symbol.for("evejs.npcMarketSellers.compilePatched");

// EveJS's routine that fills a buy order is private to marketProxyService.js.
// This adds one statement to the end of that file as Node loads it, publishing
// references to it. Only the copy in memory changes: no EveJS file on disk is
// touched, and disabling the mod undoes it. Every reference is guarded, so on
// an EveJS build where a function is gone the mod just reports itself inactive.
const INTERNALS_SNIPPET = `
;(function () {
  try {
    module.exports[${INTERNALS_KEY}] = {
      applyBuyOrderCrossingAfterModify:
        typeof applyBuyOrderCrossingAfterModify === "function" ? applyBuyOrderCrossingAfterModify : null,
      matchSellOrdersForBuyer:
        typeof matchSellOrdersForBuyer === "function" ? matchSellOrdersForBuyer : null,
      buildNativeStationMetadata:
        typeof buildNativeStationMetadata === "function" ? buildNativeStationMetadata : null,
      notifyOwnOrdersChanged:
        typeof notifyOwnOrdersChanged === "function" ? notifyOwnOrdersChanged : null,
      seedSellSupported:
        typeof buildSeedSellFillSaga === "function" && typeof executeSeedSellFillSaga === "function",
      reasonPartial: typeof ORDER_REASON_PARTIAL === "string" ? ORDER_REASON_PARTIAL : "PartialFill",
      reasonFilled: typeof ORDER_REASON_FILLED === "string" ? ORDER_REASON_FILLED : "Filled",
    };
  } catch (error) { /* mod reports itself inactive */ }
})();
`;

// Also attaches the in-game window's remote calls (lib/rpc.js) to the market
// service class once it is compiled. Players' clients already talk to that
// service, so no new network service has to be announced to them.
function installMarketInternalsExport() {
  if (Module.prototype._compile[COMPILE_PATCHED]) return;
  const originalCompile = Module.prototype._compile;
  Module.prototype._compile = function compile(content, filename, ...rest) {
    const isMarketProxy = String(filename).replace(/\\/g, "/").endsWith(MARKET_PROXY_SUFFIX);
    const result = originalCompile.call(
      this,
      isMarketProxy && typeof content === "string" ? content + INTERNALS_SNIPPET : content,
      filename,
      ...rest,
    );
    if (isMarketProxy) {
      try {
        require(path.join(__dirname, "lib", "rpc")).installRpc(this.exports, {root: EVEJS_ROOT, version: MOD_VERSION});
      } catch (error) {
        console.warn(`[${MOD_ID}] in-game window unavailable: ${String(error && error.message || error)}`);
      }
    }
    return result;
  };
  Module.prototype._compile[COMPILE_PATCHED] = true;
}

function installServiceRegistrationHook() {
  if (Module._load[INSTALLED]) return;
  const originalLoad = Module._load;
  const wrapped = new WeakMap();
  Module._load = function load(request, parent, isMain) {
    const exported = originalLoad.call(this, request, parent, isMain);
    let resolved = "";
    try {
      resolved = String(Module._resolveFilename(request, parent, isMain));
    } catch (error) {
      return exported;
    }
    if (!resolved.endsWith(SERVICE_MANAGER_SUFFIX) || typeof exported !== "function") return exported;
    if (wrapped.has(exported)) return wrapped.get(exported);

    // EveJS services must not be imported at preload time: that can start the
    // game store before the server has claimed its role. serviceManager only
    // loads after that point, so the service is required lazily here.
    let Service;
    try {
      Service = require(path.join(__dirname, "lib", "service"));
    } catch (error) {
      console.warn(`[${MOD_ID}] not started: ${String(error && error.message || error)}`);
      wrapped.set(exported, exported);
      return exported;
    }
    class NpcMarketSellersServiceManager extends exported {
      constructor(...args) {
        super(...args);
        try {
          if (!this.lookup(SERVICE_NAME)) this.register(new Service());
        } catch (error) {
          console.warn(`[${MOD_ID}] not started: ${String(error && error.message || error)}`);
        }
      }
    }
    wrapped.set(exported, NpcMarketSellersServiceManager);
    return NpcMarketSellersServiceManager;
  };
  Module._load[INSTALLED] = true;
}

installMarketInternalsExport();
installServiceRegistrationHook();
console.log(`[${MOD_ID}] v${MOD_VERSION} loaded`);
module.exports = Object.freeze({active: true, id: MOD_ID, version: MOD_VERSION});
