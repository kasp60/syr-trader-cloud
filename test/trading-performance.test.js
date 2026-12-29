import test from "node:test";
import assert from "node:assert/strict";
import { summarizeOpenTradePnl } from "../src/trading-performance.js";

test("long positions report USD PnL, not SYP", () => {
  const result=summarizeOpenTradePnl([{
    direction:"long",marginAssetSymbol:"USD",
    entryPriceMicro:100_000_000,currentPriceMicro:110_000_000,quantityMicro:2_000_000
  }]);
  assert.equal(result.USD,20);
  assert.equal(result.SYP,0);
});

test("short positions report USD PnL using the same price-difference formula", () => {
  const result=summarizeOpenTradePnl([{
    direction:"short",marginAssetSymbol:"USD",
    entryPriceMicro:100_000_000,currentPriceMicro:90_000_000,quantityMicro:2_000_000
  }]);
  assert.equal(result.USD,20);
  assert.equal(result.SYP,0);
});

test("long and short losses are combined in USD", () => {
  const result=summarizeOpenTradePnl([
    {direction:"long",marginAssetSymbol:"USD",entryPriceMicro:100_000_000,currentPriceMicro:90_000_000,quantityMicro:2_000_000},
    {direction:"short",marginAssetSymbol:"USD",entryPriceMicro:100_000_000,currentPriceMicro:110_000_000,quantityMicro:2_000_000}
  ]);
  assert.equal(result.USD,-40);
  assert.equal(result.SYP,0);
});

test("ignores malformed or unpriced open trade rows", () => {
  const result=summarizeOpenTradePnl([
    {direction:"long",entryPriceMicro:0,currentPriceMicro:1,quantityMicro:1},
    {direction:"short",entryPriceMicro:100_000_000,currentPriceMicro:0,quantityMicro:2_000_000}
  ]);
  assert.deepEqual(result,{USD:0,SYP:0});
});
