"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Small JSON file. Its one critical job is remembering temporary NPC sell
// orders across a crash so they can be cancelled on the next start.
function createStateStore(filePath) {
  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return {
        temporaryOrderIDs: Array.isArray(parsed.temporaryOrderIDs)
          ? parsed.temporaryOrderIDs.map(String).filter((id) => /^\d+$/.test(id))
          : [],
        totals: parsed.totals && typeof parsed.totals === "object" ? parsed.totals : {fills: 0, units: 0, isk: 0},
        lastTickAtMs: Number(parsed.lastTickAtMs) > 0 ? Number(parsed.lastTickAtMs) : 0,
        pendingCatchUpChecks: Math.max(0, Math.floor(Number(parsed.pendingCatchUpChecks) || 0)),
      };
    } catch (error) {
      return {temporaryOrderIDs: [], totals: {fills: 0, units: 0, isk: 0}, lastTickAtMs: 0, pendingCatchUpChecks: 0};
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

module.exports = {createStateStore};
