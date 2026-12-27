import test from "node:test";
import assert from "node:assert/strict";
import { calculateCappedPnl } from "../src/lirtak-live-engine.js";

test("market maker PnL is calculated from integer minor units", () => {
  assert.equal(calculateCappedPnl(10000, 5, 100000, 1000000, 50000), 5000);
  assert.equal(calculateCappedPnl(10000, 5, -100000, 1000000, 50000), -5000);
});

test("market maker PnL cannot exceed reserved treasury or user collateral", () => {
  assert.equal(calculateCappedPnl(10000, 20, 10000000, 1000000, 25000), 25000);
  assert.equal(calculateCappedPnl(10000, 20, -10000000, 1000000, 25000), -10000);
});

test("market maker PnL rejects unsafe arithmetic inputs", () => {
  assert.throws(() => calculateCappedPnl(Number.MAX_SAFE_INTEGER + 1, 2, 1, 1, 1));
  assert.throws(() => calculateCappedPnl(100, 0, 1, 1, 1));
});
