import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProviderTicks, isSupportedLiveInstrument, LIVE_PROVIDER_SYMBOLS } from "../src/lirtak-live.js";

test("normalizes Biquote object keyed by symbol", () => {
  const ticks = normalizeProviderTicks({
    XAUUSD: { bid: 2300, ask: 2301, mid: 2300.5 },
    BTCUSD: { symbol: "BTCUSD", bid: 90000, ask: 90001, mid: 90000.5 },
    USOIL: { bid: 70, ask: 70.1, mid: 70.05 }
  });
  assert.deepEqual(ticks.map(t => t.symbol), ["XAUUSD", "BTCUSD", "USOIL"]);
  assert.equal(ticks[0].mid, 2300.5);
});

test("normalizes nested data objects keyed by symbol", () => {
  const ticks = normalizeProviderTicks({
    data: { XAGUSD: { bid: 29, ask: 29.1, mid: 29.05 } }
  });
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].symbol, "XAGUSD");
});

test("preserves array provider responses", () => {
  const ticks = normalizeProviderTicks([
    { symbol: "XAUUSD", bid: 2300, ask: 2301, mid: 2300.5 }
  ]);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].symbol, "XAUUSD");
});

test("ignores malformed provider response values", () => {
  assert.deepEqual(normalizeProviderTicks(null), []);
  assert.deepEqual(normalizeProviderTicks({ data: { error: "offline", count: 0 } }), []);
});

test("allows oil history and demo trading alongside existing instruments", () => {
  for (const id of ["xau-usd", "xag-usd", "btc-usd", "usoil-usd"]) assert.equal(isSupportedLiveInstrument(id), true);
  assert.equal(isSupportedLiveInstrument("unknown"), false);
});

test("Biquote weekend market feed is limited to metals and oil; crypto uses Bybit 24/7", () => {
  assert.deepEqual([...LIVE_PROVIDER_SYMBOLS], ["XAUUSD", "XAGUSD", "USOIL"]);
  assert.equal(LIVE_PROVIDER_SYMBOLS.includes("BTCUSD"), false);
});
