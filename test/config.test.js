"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  DEFAULTS, FIELDS, loadConfig, readRawConfig, saveSettings, settingsView, validateField,
} = require("../lib/config");

function tempConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nms-config-"));
  const file = path.join(dir, "sellers.json");
  if (content !== undefined) fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return file;
}

test("saving changes only the edited keys and keeps everything else", () => {
  const file = tempConfig({enabled: true, tickIntervalMinutes: 1, custom: {note: "mine"}, reference: {source: "auto", timeoutMs: 1234}});
  const {revision} = readRawConfig(file);
  const saved = saveSettings({tickIntervalMinutes: 30, referenceSource: "local", offlineEnabled: true}, revision, file);
  assert.deepEqual(saved.changed.sort(), ["offlineEnabled", "referenceSource", "tickIntervalMinutes"]);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.tickIntervalMinutes, 30);
  assert.deepEqual(raw.reference, {source: "local", timeoutMs: 1234});
  assert.deepEqual(raw.offlineCatchUp, {enabled: true});
  assert.deepEqual(raw.custom, {note: "mine"});
  assert.notEqual(saved.revision, revision);
  assert.equal(loadConfig(file).tickIntervalMs, 30 * 60000);
});

test("a save based on an old revision is refused", () => {
  const file = tempConfig({tickIntervalMinutes: 15});
  const {revision} = readRawConfig(file);
  fs.writeFileSync(file, JSON.stringify({tickIntervalMinutes: 20})); // the Launcher saved meanwhile
  assert.throws(() => saveSettings({tickIntervalMinutes: 5}, revision, file), (error) => error.code === "STALE_REVISION");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).tickIntervalMinutes, 20);
});

test("invalid values are refused before anything is written", () => {
  const file = tempConfig({batchMinPercent: 1, batchMaxPercent: 10});
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => saveSettings({chanceAtReference: 2}, null, file), /at most 1/);
  assert.throws(() => saveSettings({maxFillsPerTick: 2.5}, null, file), /whole number/);
  assert.throws(() => saveSettings({referenceSource: "tq"}, null, file), /choices/);
  assert.throws(() => saveSettings({batchMinPercent: 50}, null, file), /Smallest batch/);
  assert.throws(() => saveSettings({nonsense: 1}, null, file), /Unknown setting/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("type ID lists accept comma separated text", () => {
  const field = FIELDS.find((entry) => entry.id === "onlyTypeIDs");
  assert.deepEqual(validateField(field, "34, 35;36 34"), [34, 35, 36]);
  assert.deepEqual(validateField(field, ""), []);
  assert.throws(() => validateField(field, "34, abc"), /type IDs/);
});

test("the settings view falls back to defaults for missing keys", () => {
  const view = settingsView({tickIntervalMinutes: 1});
  assert.equal(view.tickIntervalMinutes, 1);
  assert.equal(view.chanceAtReference, DEFAULTS.chanceAtReference);
  assert.equal(view.referenceSource, "auto");
  assert.equal(view.offlineEnabled, false);
});

test("a missing file means defaults; a broken file disables trading", () => {
  const missing = loadConfig(tempConfig());
  assert.equal(missing.enabled, true);
  assert.equal(missing.loadError, undefined);
  const broken = loadConfig(tempConfig("{ not json"));
  assert.equal(broken.enabled, false);
  assert.ok(broken.loadError);
});
