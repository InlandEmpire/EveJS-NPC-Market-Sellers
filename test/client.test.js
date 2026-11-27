"use strict";
// Runs the Python companion check (test/client/check_menu.py) against answers
// recorded from the real RPC handlers. Skipped when Python 3 is not installed.
const test = require("node:test");
const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const python = ["python", "python3", "py"].find((name) => {
  const probe = spawnSync(name, ["--version"], {encoding: "utf8"});
  return probe.status === 0 && /Python 3/.test(`${probe.stdout}${probe.stderr}`);
});

test("client companion works against the server's real answers", {skip: python ? false : "Python 3 not found"}, () => {
  const fixtures = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nms-client-")), "fixtures.json");
  const made = spawnSync(process.execPath, [path.join(__dirname, "client", "fixtures.js"), fixtures], {encoding: "utf8"});
  assert.equal(made.status, 0, made.stderr);
  const run = spawnSync(python, ["-I", path.join(__dirname, "client", "check_menu.py"),
    path.join(ROOT, "client", "menu.py"), fixtures], {encoding: "utf8", timeout: 60000});
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /client companion check passed/);
});
