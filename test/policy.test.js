"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {batchQuantity, fillChance} = require("../lib/policy");
const {normalizeConfig} = require("../lib/config");

const config = normalizeConfig({});

test("chance is full at or above the reference price", () => {
  assert.equal(fillChance(100, 100, config), 0.35);
  assert.equal(fillChance(500, 100, config), 0.35);
});

test("lowball bids never fill", () => {
  assert.equal(fillChance(69.99, 100, config), 0);
  assert.equal(fillChance(0.01, 1e9, config), 0);
});

test("chance scales linearly between floor and reference", () => {
  assert.ok(Math.abs(fillChance(85, 100, config) - 0.175) < 1e-9);
  assert.equal(fillChance(70, 100, config), 0);
});

test("missing prices give no chance", () => {
  assert.equal(fillChance(100, 0, config), 0);
  assert.equal(fillChance(0, 100, config), 0);
  assert.equal(fillChance(NaN, 100, config), 0);
});

test("batch stays within 1..remaining and honours the percent range", () => {
  assert.equal(batchQuantity(1000, 1, config, 0), 1);       // 0.01% of 1000 -> min 1
  assert.equal(batchQuantity(1000, 1, config, 0.999999), 99); // just under 10%
  assert.equal(batchQuantity(1, 1, config, 0.5), 1);
  assert.equal(batchQuantity(0, 1, config, 0.5), 0);
  for (let i = 0; i < 1000; i += 1) {
    const quantity = batchQuantity(5000, 1, config, Math.random());
    assert.ok(quantity >= 1 && quantity <= 500);
  }
});

test("batch respects the order's minimum volume", () => {
  assert.equal(batchQuantity(1000, 50, config, 0), 50);
  assert.equal(batchQuantity(30, 50, config, 0), 30);
});

test("small batches are more common than large ones", () => {
  let small = 0;
  for (let i = 0; i < 10000; i += 1) if (batchQuantity(100000, 1, config, Math.random()) < 5000) small += 1;
  assert.ok(small > 6000, `expected a skew to small batches, got ${small}/10000`);
});
