"use strict";

// One process-wide slot shared by the service (which owns the engine) and the
// RPC handlers attached to EveJS's marketProxy service. Symbol.for keeps it
// unique even if the mod's modules were loaded twice.
const KEY = Symbol.for("evejs.npcMarketSellers.runtime");

function runtime() {
  if (!globalThis[KEY]) globalThis[KEY] = {service: null};
  return globalThis[KEY];
}

module.exports = {KEY, runtime};
