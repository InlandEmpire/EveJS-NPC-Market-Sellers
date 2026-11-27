"use strict";

// Builds the two files a GitHub release needs for the EveJS Launcher's
// "Check mod updates":
//   dist/NPC-Market-Sellers-<version>.zip          the mod, as Mods -> Add ZIP imports it
//   dist/NPC-Market-Sellers-<version>.update.json  the compatibility sidecar
//
// Usage:  node tools/build-release.js
// Then create a GitHub release tagged v<version> in
// InlandEmpire/EveJS-NPC-Market-Sellers and attach both files.
//
// No dependencies. Refuses to build when versions disagree or the Launcher
// settings form and lib/config.js have drifted apart.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.resolve(__dirname, "..");
const FOLDER = "npc-market-sellers";

// Package contents: [source path, path inside the mod folder].
function packageFiles(manifest) {
  const files = [
    ["evejs-launcher.mod.json", "evejs-launcher.mod.json"],
    // The Launcher imports a mod disabled and renames this when enabling it.
    ["loader.js", "loader.js.disabled"],
    ["README.md", "README.md"],
    ["CHANGELOG.md", "CHANGELOG.md"],
    ["LICENSE", "LICENSE"],
    [manifest.clientMenu.entrypoint, manifest.clientMenu.entrypoint],
  ];
  for (const name of fs.readdirSync(path.join(ROOT, "lib")).sort()) {
    if (name.endsWith(".js")) files.push([`lib/${name}`, `lib/${name}`]);
  }
  return files;
}

function defaultSettingsText() {
  const {DEFAULTS} = require(path.join(ROOT, "lib", "config"));
  return JSON.stringify(DEFAULTS, null, 2) + "\n";
}

function check(manifest) {
  const problems = [];
  const loader = fs.readFileSync(path.join(ROOT, "loader.js"), "utf8");
  const loaderVersion = (loader.match(/MOD_VERSION = "([^"]+)"/) || [])[1];
  if (loaderVersion !== manifest.version) problems.push(`loader.js says ${loaderVersion}, manifest says ${manifest.version}`);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version)) problems.push(`version ${manifest.version} is not SemVer`);
  const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  if (!changelog.includes(`## ${manifest.version}`)) problems.push(`CHANGELOG.md has no "## ${manifest.version}" section`);
  const menu = fs.readFileSync(path.join(ROOT, manifest.clientMenu.entrypoint));
  if (menu.length > 128 * 1024) problems.push(`${manifest.clientMenu.entrypoint} is over the Launcher's 128 KiB limit`);

  const {FIELDS, DEFAULTS} = require(path.join(ROOT, "lib", "config"));
  const launcherFields = new Map((manifest.settings.fields || []).map((field) => [field.id, field]));
  for (const field of FIELDS.filter((entry) => !entry.inGameOnly)) {
    const declared = launcherFields.get(field.id);
    if (!declared) { problems.push(`Launcher settings lack ${field.id}`); continue; }
    launcherFields.delete(field.id);
    if (JSON.stringify(declared.key) !== JSON.stringify(field.key)) problems.push(`${field.id}: key differs`);
    if (declared.type !== field.type) problems.push(`${field.id}: type differs`);
    for (const bound of ["minimum", "maximum"]) {
      if (declared[bound] !== field[bound]) problems.push(`${field.id}: ${bound} differs`);
    }
    let value = DEFAULTS;
    for (const part of field.key) value = value && value[part];
    if (JSON.stringify(declared.default) !== JSON.stringify(value)) problems.push(`${field.id}: default differs`);
  }
  for (const id of launcherFields.keys()) problems.push(`Launcher settings declare unknown field ${id}`);
  return problems;
}

// ---- minimal ZIP writer (deflate, no extras) ----

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return {time, day};
}

function writeZip(target, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const {time, day} = dosDateTime(new Date());
  for (const {name, data} of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = zlib.deflateRawSync(data, {level: 9});
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(target, Buffer.concat([...locals, ...centrals, end]));
}

function build({outDir = path.join(ROOT, "dist")} = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "evejs-launcher.mod.json"), "utf8"));
  const problems = check(manifest);
  if (problems.length) throw new Error(`Release not built:\n  - ${problems.join("\n  - ")}`);
  const asset = manifest.updates.asset.replace("{version}", manifest.version);
  const entries = packageFiles(manifest).map(([source, inside]) => ({
    name: `${FOLDER}/${inside}`,
    data: fs.readFileSync(path.join(ROOT, source)),
  }));
  // Ship documented defaults, not whatever the developer's own copy is set to.
  // Installed copies keep their own file: the Launcher preserves it on update.
  entries.push({name: `${FOLDER}/config/sellers.json`, data: Buffer.from(defaultSettingsText())});
  fs.mkdirSync(outDir, {recursive: true});
  const zipPath = path.join(outDir, asset);
  writeZip(zipPath, entries);
  const sidecar = {schemaVersion: 1, id: manifest.id, version: manifest.version, asset};
  if (manifest.compatibility && manifest.compatibility.evejsVersions) {
    sidecar.evejsVersions = manifest.compatibility.evejsVersions;
  }
  const sidecarPath = zipPath.replace(/\.zip$/i, ".update.json");
  fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2) + "\n");
  return {zipPath, sidecarPath, files: entries.map((entry) => entry.name), version: manifest.version};
}

if (require.main === module) {
  try {
    const result = build();
    console.log(`Built v${result.version}:`);
    console.log(`  ${path.relative(ROOT, result.zipPath)}`);
    console.log(`  ${path.relative(ROOT, result.sidecarPath)}`);
    console.log(`Create a GitHub release tagged v${result.version} and attach both files.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {build, check, defaultSettingsText, writeZip};
