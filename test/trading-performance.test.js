import test from "node:test";
import assert from "node:assert/strict";
import { summarizeOpenTradePnl } from "../src/trading-performance.js";

test("summarizes long unrealized P/L in SYP", () => {
  const result=summarizeOpenTradePnl([{
    direction:"long",marginAssetSymbol:"SYP",
    entryPriceMicro:100_000_000,currentPriceMicro:101_000_000,quantityMicro:2_000_000
  }]);
  assert.equal(result.SYP,2);
  assert.equal(result.USD,0);
});

test("summarizes short unrealized P/L in USD", () => {
  const result=summarizeOpenTradePnl([{
    direction:"short",marginAssetSymbol:"USD",
    entryPriceMicro:100_000_000,currentPriceMicro:90_000_000,quantityMicro:2_000_000
  }]);
  assert.equal(result.USD,0.2);
});

test("keeps currencies separate and handles losses", () => {
  const result=summarizeOpenTradePnl([
    {direction:"long",marginAssetSymbol:"SYP",entryPriceMicro:100_000_000,currentPriceMicro:99_000_000,quantityMicro:2_000_000},
    {direction:"short",marginAssetSymbol:"USD",entryPriceMicro:100_000_000,currentPriceMicro:105_000_000,quantityMicro:2_000_000}
  ]);
  assert.equal(result.SYP,-2);
  assert.equal(result.USD,-0.1);
});

test("ignores malformed open trade rows", () => {
  const result=summarizeOpenTradePnl([{direction:"long",marginAssetSymbol:"SYP",entryPriceMicro:0,currentPriceMicro:1,quantityMicro:1}]);
  assert.deepEqual(result,{SYP:0,USD:0});
});
