"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

// Runs only against a real EveJS installation:
//   EVEJS_ROOT=<path to EveJS-Server> node --test test/
// Nothing in that installation is started or written.
const root = process.env.EVEJS_ROOT;

test("an EveJS installation has everything the mod uses", {skip: !root && "EVEJS_ROOT not set"}, () => {
  const {checkEvejs} = require("../tools/check-evejs");
  const result = checkEvejs(root);
  assert.deepEqual(result.problems, [], `EveJS ${result.version} at ${result.root}`);
  assert.equal(result.internals.seedSellSupported, true);
});
