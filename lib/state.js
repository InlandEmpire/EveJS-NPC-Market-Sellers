"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ACTIVITY_LIMIT = 500;
const ACTIVITY_MAX_AGE_MS = 30 * 24 * 3600000;

function emptyState() {
  return {
    temporaryOrderIDs: [],
    totals: {fills: 0, units: 0, isk: 0},
    lastTickAtMs: 0,
    pendingCatchUpChecks: 0,
    activity: [],
    orderStats: {},
  };
}

function cleanActivity(list, now = Date.now()) {
  return (Array.isArray(list) ? list : [])
    .filter((entry) => entry && typeof entry === "object" && Number(entry.at) > 0 && now - Number(entry.at) <= ACTIVITY_MAX_AGE_MS)
    .slice(-ACTIVITY_LIMIT);
}

// Small JSON file. Its one critical job is remembering temporary NPC sell
// orders across a crash so they can be cancelled on the next start. It also
// keeps the recent sales the in-game window lists.
function createStateStore(filePath) {
  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const stats = parsed.orderStats && typeof parsed.orderStats === "object" && !Array.isArray(parsed.orderStats)
        ? parsed.orderStats
        : {};
      return {
        temporaryOrderIDs: Array.isArray(parsed.temporaryOrderIDs)
          ? parsed.temporaryOrderIDs.map(String).filter((id) => /^\d+$/.test(id))
          : [],
        totals: parsed.totals && typeof parsed.totals === "object" ? parsed.totals : {fills: 0, units: 0, isk: 0},
        lastTickAtMs: Number(parsed.lastTickAtMs) > 0 ? Number(parsed.lastTickAtMs) : 0,
        pendingCatchUpChecks: Math.max(0, Math.floor(Number(parsed.pendingCatchUpChecks) || 0)),
        activity: cleanActivity(parsed.activity),
        orderStats: stats,
      };
    } catch (error) {
      return emptyState();
    }
  }
  function save(state) {
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    const temporary = `${filePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
    fs.renameSync(temporary, filePath);
  }
  return {filePath, load, save};
}

module.exports = {ACTIVITY_LIMIT, ACTIVITY_MAX_AGE_MS, cleanActivity, createStateStore, emptyState};
