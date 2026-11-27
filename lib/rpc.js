"use strict";

// Remote calls for the in-game window (client/menu.py). They are attached to
// EveJS's existing marketProxy service, which every client can already reach,
// as Handle_NpcSellers* methods. Each takes one JSON text argument and
// returns JSON text: {success: true, ...} or {success: false, message}.
//
// Only Configure and RunNow change anything, and both require a staff
// (server owner / GM) account. Everything else reads.
const path = require("node:path");
const {runtime} = require("./runtime");
const {GROUPS, publicFields, readRawConfig, saveSettings, settingsView} = require("./config");

const INSTALLED = Symbol.for("evejs.npcMarketSellers.rpcInstalled");
const MAX_ORDERS = 200;

function clientText(value, maximum = 16384) {
  if (value && ["wstring", "token", "rawstr"].includes(value.type)) value = value.value;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (value === undefined || value === null) return "{}";
  if (typeof value !== "string" || Buffer.byteLength(value) > maximum) throw new Error("Invalid or oversized request");
  return value;
}

function parse(args, maximum) {
  const input = JSON.parse(clientText(Array.isArray(args) ? args[0] : args, maximum) || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid request");
  return input;
}

function characterID(session) {
  const id = Number(session && (session.characterID || session.charid));
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Log in with a character first");
  return id;
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function createHandlers({getService = () => runtime().service, hasStaff, version = ""} = {}) {
  const service = () => {
    const current = getService();
    if (!current) throw new Error("NPC Market Sellers is not running on this server");
    return current;
  };
  const staff = (session) => {
    try {
      return Boolean(hasStaff && hasStaff(session));
    } catch (error) {
      return false;
    }
  };
  const wrap = (action) => async function handler(args, session) {
    try {
      const id = characterID(session);
      return JSON.stringify({success: true, ...await action(args, session, id)});
    } catch (error) {
      return JSON.stringify({
        success: false,
        code: error && error.code ? String(error.code) : undefined,
        message: String(error && error.message || error).slice(0, 500),
      });
    }
  };

  function statePayload(session) {
    const current = service();
    current.maybeReloadConfig();
    let raw = {};
    let revision = "";
    let readError = "";
    try {
      const read = readRawConfig(current.configPath);
      raw = read.raw;
      revision = read.revision;
    } catch (error) {
      readError = String(error && error.message || error);
    }
    return {
      version,
      values: settingsView(raw),
      fields: publicFields(),
      groups: GROUPS,
      revision,
      readError,
      status: current.status(),
      canConfigure: staff(session),
    };
  }

  return {
    Handle_NpcSellersGetState: wrap(async (args, session) => statePayload(session)),

    // Price advice for the buy window. Input: typeID, price, quantity,
    // stationID, regionID (the client's guess), duration (days, 0 =
    // immediate), minVolume.
    Handle_NpcSellersQuote: wrap(async (args) => {
      const current = service();
      const input = parse(args);
      const typeID = Number(input.typeID);
      const price = finite(input.price);
      const quantity = Math.floor(finite(input.quantity, 1));
      if (!Number.isSafeInteger(typeID) || typeID <= 0) throw new Error("Unknown item");
      const order = {
        typeID,
        price: price > 0 ? price : 0,
        remaining: Math.max(1, quantity),
        minVolume: Math.max(1, Math.floor(finite(input.minVolume, 1))),
        regionID: current.resolveRegion(Number(input.stationID), Number(input.regionID)),
        isCorp: input.isCorp === true,
      };
      const preview = await current.preview(order);
      const duration = Number(input.duration);
      return {
        preview: {
          ...preview,
          immediate: Number.isFinite(duration) && duration === 0,
          noPrice: !(price > 0),
        },
        status: current.status(),
      };
    }),

    Handle_NpcSellersGetOrders: wrap(async (args, session, id) => {
      const current = service();
      current.maybeReloadConfig();
      const orders = await current.listBuyOrders(id);
      const shown = orders.slice(0, MAX_ORDERS);
      const rows = [];
      const summary = {count: orders.length, escrowISK: 0, wantedUnits: 0, filledUnits: 0, filledISK: 0, eligible: 0};
      for (const order of shown) {
        const preview = await current.preview(order);
        const stats = current.orderStats(order.orderID);
        summary.escrowISK += order.price * order.remaining;
        summary.wantedUnits += order.remaining;
        if (stats) {
          summary.filledUnits += Number(stats.units) || 0;
          summary.filledISK += Number(stats.isk) || 0;
        }
        if (preview.eligible) summary.eligible += 1;
        rows.push({
          orderID: order.orderID,
          typeID: order.typeID,
          stationID: order.stationID,
          regionID: order.regionID,
          price: order.price,
          remaining: order.remaining,
          entered: order.entered,
          minVolume: order.minVolume,
          issuedAt: order.issuedAt,
          durationDays: order.durationDays,
          isCorp: order.isCorp,
          settling: current.hasPendingSaga(order.orderID),
          preview,
          stats,
        });
      }
      return {orders: rows, summary, truncated: orders.length > shown.length, status: current.status()};
    }),

    Handle_NpcSellersActivity: wrap(async (args, session, id) => {
      const current = service();
      const input = parse(args);
      const all = input.all === true && staff(session);
      const limit = Math.min(500, Math.max(1, Math.floor(finite(input.limit, 200))));
      return {activity: current.activity({characterID: all ? 0 : id, limit}), all, totals: current.totals()};
    }),

    Handle_NpcSellersConfigure: wrap(async (args, session, id) => {
      if (!staff(session)) throw new Error("Only the server owner or a GM can change NPC seller settings");
      const current = service();
      const input = parse(args, 65536);
      const saved = saveSettings(input.values, input.revision, current.configPath);
      current.reloadConfig(`in-game settings by character ${id}`);
      return {
        ...statePayload(session),
        changed: saved.changed,
        message: saved.changed.length
          ? "Settings saved. They apply from the next check."
          : "Nothing changed.",
      };
    }),

    Handle_NpcSellersRunNow: wrap(async (args, session) => {
      if (!staff(session)) throw new Error("Only the server owner or a GM can start a check");
      const current = service();
      const result = await current.runOnce();
      return {result, status: current.status()};
    }),
  };
}

function installRpc(Service, options = {}) {
  if (typeof Service !== "function" || !Service.prototype) throw new Error("marketProxy service class not found");
  if (Service.prototype[INSTALLED]) return false;
  let hasStaff = options.hasStaff;
  if (!hasStaff && options.root) {
    // Resolved on first use: accountRoleProfiles is an EveJS module and must
    // not load while EveJS is still compiling the market service.
    hasStaff = (session) => {
      const profiles = require(path.join(options.root, "server", "src", "services", "account", "accountRoleProfiles.js"));
      return profiles.hasStaffAccountRole(session);
    };
  }
  const handlers = createHandlers({...options, hasStaff});
  for (const [name, handler] of Object.entries(handlers)) {
    if (Object.prototype.hasOwnProperty.call(Service.prototype, name)) continue;
    Object.defineProperty(Service.prototype, name, {value: handler, writable: true, configurable: true});
  }
  Object.defineProperty(Service.prototype, INSTALLED, {value: true});
  return true;
}

module.exports = {characterID, clientText, createHandlers, installRpc, parse};
