import test from "node:test";
import assert from "node:assert/strict";
import { calculateCrossMarginPosition } from "../src/cross-margin.js";

test("LONG uses the full available wallet balance, not only isolated margin",()=>{
  const result=calculateCrossMarginPosition([{direction:"long",entryPriceMicro:100000000,quantityMicro:1000000000}],50000);
  assert.equal(result.liquidationPriceMicro,50000000);
  assert.equal(result.equityMinor,50000);
});

test("SHORT uses the full available wallet balance",()=>{
  const result=calculateCrossMarginPosition([{direction:"short",entryPriceMicro:100000000,quantityMicro:1000000000}],50000);
  assert.equal(result.liquidationPriceMicro,150000000);
});

test("multiple LONG positions share equity using their weighted entry and total quantity",()=>{
  const result=calculateCrossMarginPosition([
    {direction:"long",entryPriceMicro:100000000,quantityMicro:1000000000},
    {direction:"long",entryPriceMicro:120000000,quantityMicro:1000000000}
  ],100000);
  assert.equal(result.liquidationPriceMicro,60000000);
  assert.equal(result.positionCount,2);
});

test("multiple SHORT positions share equity across their full portfolio",()=>{
  const result=calculateCrossMarginPosition([
    {direction:"short",entryPriceMicro:100000000,quantityMicro:1000000000},
    {direction:"short",entryPriceMicro:120000000,quantityMicro:1000000000}
  ],100000);
  assert.equal(result.liquidationPriceMicro,110000000);
});

test("additional free wallet balance delays LONG liquidation",()=>{
  const one=calculateCrossMarginPosition([{direction:"long",entryPriceMicro:100000000,quantityMicro:1000000000}],10000);
  const two=calculateCrossMarginPosition([{direction:"long",entryPriceMicro:100000000,quantityMicro:1000000000}],50000);
  assert.ok(two.liquidationPriceMicro<one.liquidationPriceMicro);
});

test("rejects mixed directions, empty positions, and invalid inputs",()=>{
  assert.throws(()=>calculateCrossMarginPosition([],1000));
  assert.throws(()=>calculateCrossMarginPosition([{direction:"long",entryPriceMicro:0,quantityMicro:10}],1000));
  assert.throws(()=>calculateCrossMarginPosition([
    {direction:"long",entryPriceMicro:100,quantityMicro:10},
    {direction:"short",entryPriceMicro:100,quantityMicro:10}
  ],1000));
});
