"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const {build, check} = require("../tools/build-release");

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "evejs-launcher.mod.json"), "utf8"));

// Reads back the entries of a ZIP the builder wrote.
function readZip(file) {
  const data = fs.readFileSync(file);
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString("utf8", at + 46, at + 46 + nameLength);
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    entries.set(name, zlib.inflateRawSync(data.subarray(start, start + size)));
    at += 46 + nameLength;
  }
  return entries;
}

test("manifest declares updates, the Mods menu and EveJS 261126.2 and 261130.2", () => {
  assert.equal(manifest.updates.provider, "github");
  assert.equal(manifest.updates.repository, "InlandEmpire/EveJS-NPC-Market-Sellers");
  assert.equal(manifest.updates.tagPrefix, "v");
  assert.ok(manifest.compatibility.evejsVersions.includes("261126.2"));
  assert.ok(manifest.compatibility.evejsVersions.includes("261130.2"));
  assert.equal(manifest.clientMenu.entrypoint, "client/menu.py");
  assert.ok(manifest.settings.files.some((file) => file.base === "mod" && file.path === "config/sellers.json"),
    "the settings file is preserved across updates");
});

test("Launcher settings form, lib/config.js and versions agree", () => {
  assert.deepEqual(check(manifest), []);
});

test("release ZIP and sidecar match what the Launcher expects", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nms-release-"));
  const result = build({outDir});
  assert.equal(path.basename(result.zipPath), `NPC-Market-Sellers-${manifest.version}.zip`);
  const sidecar = JSON.parse(fs.readFileSync(result.sidecarPath, "utf8"));
  assert.deepEqual(sidecar, {
    schemaVersion: 1, id: "npc-market-sellers", version: manifest.version,
    asset: path.basename(result.zipPath), evejsVersions: manifest.compatibility.evejsVersions,
  });
  const entries = readZip(result.zipPath);
  assert.ok(entries.has("npc-market-sellers/loader.js.disabled"));
  assert.ok(!entries.has("npc-market-sellers/loader.js"), "imported mods start disabled");
  assert.ok(entries.has("npc-market-sellers/client/menu.py"));
  assert.ok(entries.has("npc-market-sellers/lib/rpc.js"));
  assert.ok(![...entries.keys()].some((name) => name.includes("/test/") || name.includes("/_state/")));
  const shipped = JSON.parse(entries.get("npc-market-sellers/config/sellers.json"));
  assert.equal(shipped.tickIntervalMinutes, 15, "ships documented defaults");
  assert.equal(JSON.parse(entries.get("npc-market-sellers/evejs-launcher.mod.json")).version, manifest.version);
});
