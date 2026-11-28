import test from "node:test";
import assert from "node:assert/strict";
import { nextMarketPrice } from "../src/market-motion.js";

const reference = 151_000_000;
const lower = reference;
const upper = reference + 500_000;

const move = (previous, magnitudeSample, directionSample, extra = {}) =>
  nextMarketPrice({
    previous,
    reference,
    volatilityBps: 80,
    magnitudeSample,
    directionSample,
    ...extra
  });

test("admin reference is the hard floor and price never exceeds +0.5 SYP", () => {
  for (let i = 0; i < 100; i++) {
    const next = move(reference + (i * 10_000), (i % 10) / 10, (i % 7) / 7);
    assert.ok(next >= lower && next <= upper);
    assert.equal(next % 10_000, 0, "bot price must be an exact piastre");
  }
});

test("step sizes vary instead of repeating a fixed interval", () => {
  const steps = [
    move(reference, 0.05, 0.1),
    move(reference, 0.35, 0.9),
    move(reference, 0.75, 0.2),
    move(reference, 0.95, 0.8)
  ].map(price => price - reference);
  assert.ok(new Set(steps).size > 1);
  assert.ok(steps.every(step => step > 0 && step <= 500_000));
});

test("at the admin floor the next move is always upward", () => {
  assert.ok(move(lower, 0.5, 0.99) > lower);
  assert.ok(move(lower, 0.5, 0.0) > lower);
});

test("at the upper edge the next move is always downward", () => {
  assert.ok(move(upper, 0.5, 0.0) < upper);
  assert.ok(move(upper, 0.5, 0.99) < upper);
});

test("custom admin bounds keep every random move between the two selected prices", () => {
  const lowerBound=151_000_000,upperBound=152_000_000;
  for(let i=0;i<200;i++){
    const next=nextMarketPrice({previous:lowerBound+(i%101)*10_000,reference,lowerBound,upperBound,
      volatilityBps:80,magnitudeSample:(i%17)/17,directionSample:(i%13)/13});
    assert.ok(next>=lowerBound&&next<=upperBound);
    assert.equal(next%10_000,0);
  }
});

test("a narrow custom range still moves by whole piastres without escaping", () => {
  const lowerBound=151_000_000,upperBound=lowerBound+20_000;
  const next=nextMarketPrice({previous:lowerBound+10_000,reference,lowerBound,upperBound,
    magnitudeSample:0.9,directionSample:0.1});
  assert.ok(next>=lowerBound&&next<=upperBound);
  assert.equal(next%10_000,0);
});

test("invalid custom bounds are rejected", () => {
  assert.throws(()=>nextMarketPrice({previous:reference,reference,lowerBound:152_000_000,upperBound:151_000_000,
    magnitudeSample:0.5,directionSample:0.5}),/invalid/);
  assert.throws(()=>nextMarketPrice({previous:reference,reference,lowerBound:151_000_000,upperBound:151_000_000,
    magnitudeSample:0.5,directionSample:0.5}),/invalid/);
});

test("changing the admin reference resets the allowed band to the new floor", () => {
  const nextReference = 152_000_000;
  const next = nextMarketPrice({
    previous: reference + 200_000,
    reference: nextReference,
    volatilityBps: 80,
    magnitudeSample: 0.5,
    directionSample: 0.5
  });
  assert.ok(next >= nextReference && next <= nextReference + 500_000);
  assert.equal(next % 10_000, 0);
});

test("sub-piastre previous prices and admin references are normalized to cents", () => {
  const next = nextMarketPrice({
    previous: 151_123_456,
    reference: 151_004_321,
    volatilityBps: 80,
    magnitudeSample: 0.5,
    directionSample: 0.1
  });
  assert.equal(next % 10_000, 0);
  assert.ok(next >= 151_000_000 && next <= 151_500_000);
});

test("invalid movement samples are rejected", () => {
  assert.throws(() => move(reference, 1, 0.5), /invalid/);
  assert.throws(() => move(0, 0.5, 0.5), /invalid/);
});
