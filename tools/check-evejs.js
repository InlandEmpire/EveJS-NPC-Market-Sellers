"use strict";

// Checks an EveJS installation for everything this mod needs from it, without
// starting it: no game store, database or market daemon is opened.
//
//   node tools/check-evejs.js <path to EveJS-Server>
//
// Loads loader.js, then compiles EveJS's own marketProxyService.js through it
// with every EveJS module it requires replaced by an inert stand-in. Reports
// whether the loader still finds the private buy-order fill routine, order
// notices and seeded sell settlement, whether the in-game window's calls
// attach, and whether marketEscrowState still exports what the engine uses.
// Run it before adding a new EveJS version to compatibility.evejsVersions.
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const INTERNALS_KEY = Symbol.for("evejs.npcMarketSellers.internals");
const WINDOW_CALLS = [
  "Handle_NpcSellersGetState", "Handle_NpcSellersQuote", "Handle_NpcSellersGetOrders",
  "Handle_NpcSellersActivity", "Handle_NpcSellersConfigure", "Handle_NpcSellersRunNow",
];
const ESCROW_EXPORTS = ["listEscrowRecords", "getEscrowRecord", "putEscrowRecordDurable"];

// Stands in for any EveJS module: every property, call and construction
// yields another stand-in, so marketProxyService's top level runs to the end.
function inert() {
  return new Proxy(function stub() {}, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => "";
      if (key === Symbol.iterator) return function* empty() {};
      if (key === "then") return undefined;
      if (key === "prototype") return Object.prototype;
      return inert();
    },
    apply: () => inert(),
    construct: () => ({}),
  });
}

class StandInBaseService {
  constructor(name) {
    this.name = name;
  }
}

function checkEvejs(evejsRoot) {
  const root = path.resolve(evejsRoot);
  const problems = [];
  const marketDir = path.join(root, "server", "src", "services", "market");
  const proxyFile = path.join(marketDir, "marketProxyService.js");
  const escrowFile = path.join(marketDir, "marketEscrowState.js");
  let version = "";
  try {
    version = String(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || "");
  } catch (error) {
    problems.push(`no package.json in ${root}`);
  }
  for (const file of [proxyFile, escrowFile]) {
    if (!fs.existsSync(file)) problems.push(`missing ${path.relative(root, file)}`);
  }
  if (problems.length) return {root, version, problems};

  process.env.EVEJS_ROOT = root;
  require(path.join(ROOT, "loader.js"));
  const proxy = new Module(proxyFile, module);
  proxy.filename = proxyFile;
  proxy.paths = Module._nodeModulePaths(marketDir);
  proxy.require = (request) => {
    if (Module.isBuiltin(request)) return require(request);
    if (/(^|[\\/])baseService(\.js)?$/.test(request)) return StandInBaseService;
    return inert();
  };
  try {
    proxy._compile(fs.readFileSync(proxyFile, "utf8"), proxyFile);
  } catch (error) {
    problems.push(`marketProxyService.js did not load with stand-ins: ${error.message}`);
    return {root, version, problems};
  }

  const Service = proxy.exports;
  const internals = Service && Service[INTERNALS_KEY];
  if (!internals) {
    problems.push("the loader did not publish the market internals");
  } else {
    // matchSellOrdersForBuyer is what fills buy orders in Upwell structures
    // (it accepts the buyer's session; the after-modify routine passes none).
    for (const name of ["applyBuyOrderCrossingAfterModify", "matchSellOrdersForBuyer", "notifyOwnOrdersChanged"]) {
      if (typeof internals[name] !== "function") problems.push(`market function ${name} not found`);
    }
    if (internals.seedSellSupported !== true) problems.push("seeded sell settlement not found");
  }
  const attached = Service && Service.prototype ? Object.getOwnPropertyNames(Service.prototype) : [];
  for (const name of WINDOW_CALLS) {
    if (!attached.includes(name)) problems.push(`window call ${name} not attached`);
  }

  const escrow = fs.readFileSync(escrowFile, "utf8");
  const exported = escrow.slice(escrow.lastIndexOf("module.exports"));
  for (const name of ESCROW_EXPORTS) {
    if (!new RegExp(`^function ${name}\\b`, "m").test(escrow) || !new RegExp(`\\b${name}\\b`).test(exported)) {
      problems.push(`marketEscrowState.${name} not exported`);
    }
  }
  return {
    root,
    version,
    internals: internals ? Object.fromEntries(Object.entries(internals)
      .map(([key, value]) => [key, typeof value === "function" ? "function" : value])) : null,
    problems,
  };
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: node tools/check-evejs.js <path to EveJS-Server>");
    process.exitCode = 2;
  } else {
    const result = checkEvejs(target);
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "evejs-launcher.mod.json"), "utf8"));
    const listed = (manifest.compatibility && manifest.compatibility.evejsVersions) || [];
    console.log(`EveJS ${result.version || "(unknown version)"} at ${result.root}`);
    if (result.problems.length) {
      console.log("NOT compatible:");
      for (const problem of result.problems) console.log(`  - ${problem}`);
      process.exitCode = 1;
    } else {
      console.log("Everything the mod uses is present.");
      if (result.version && !listed.includes(result.version)) {
        console.log(`Not yet listed in compatibility.evejsVersions (${listed.join(", ")}).`);
      }
    }
  }
}

module.exports = {checkEvejs};
