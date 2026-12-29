import test from "node:test";
import assert from "node:assert/strict";
import { calculateCrossMarginPosition } from "../src/cross-margin.js";

test("single position uses all available wallet equity",()=>{
  const result=calculateCrossMarginPosition(100000000,"long",10000,10,50000,100000);
  assert.equal(result.lossBudgetMinor,50000);
  assert.equal(result.liquidationPriceMicro,50000000);
});

test("short liquidation is delayed by cross-wallet equity",()=>{
  const result=calculateCrossMarginPosition(100000000,"short",10000,10,50000,100000);
  assert.equal(result.lossBudgetMinor,50000);
  assert.equal(result.liquidationPriceMicro,150000000);
});

test("multiple positions share account equity by notional weight",()=>{
  const result=calculateCrossMarginPosition(100000000,"long",10000,10,100000,200000);
  assert.equal(result.lossBudgetMinor,50000);
  assert.equal(result.liquidationPriceMicro,50000000);
});

test("rejects invalid inputs",()=>{
  assert.throws(()=>calculateCrossMarginPosition(0,"long",100,2,1000,200));
});
