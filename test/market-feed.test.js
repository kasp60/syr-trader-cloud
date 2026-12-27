import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBinanceTicker, isFreshProviderTimestamp, isPlausibleQuoteMove } from "../src/market-feed.js";

test("normalizes Binance BTCUSDT ticker into the existing BTC/USD quote shape", () => {
  const quote = normalizeBinanceTicker({
    e: "24hrTicker", E: 1798400000000, s: "BTCUSDT",
    b: "87000.10", a: "87000.30", c: "87000.20"
  }, 1798400001000);
  assert.equal(quote.bidMicro, 87000100000);
  assert.equal(quote.askMicro, 87000300000);
  assert.equal(quote.midMicro, 87000200000);
  assert.equal(quote.source, "binance_spot_btcusdt");
  assert.equal(quote.providerTimestamp, new Date(1798400000000).toISOString());
});

test("rejects other symbols, invalid spreads, and stale Binance ticks", () => {
  assert.equal(normalizeBinanceTicker({ s: "ETHUSDT", E: 1798400000000, b: "1", a: "2" }, 1798400001000), null);
  assert.equal(normalizeBinanceTicker({ s: "BTCUSDT", E: 1798400000000, b: "2", a: "1" }, 1798400001000), null);
  assert.equal(normalizeBinanceTicker({ s: "BTCUSDT", E: 1798399900000, b: "2", a: "3" }, 1798400001000), null);
});

test("provider freshness guard rejects stale and future timestamps", () => {
  const now = 1798400001000;
  assert.equal(isFreshProviderTimestamp(new Date(now - 30001).toISOString(), now), false);
  assert.equal(isFreshProviderTimestamp(new Date(now - 30000).toISOString(), now), true);
  assert.equal(isFreshProviderTimestamp(new Date(now + 30001).toISOString(), now), false);
});

test("rejects isolated market price jumps greater than 20 percent", () => {
  assert.equal(isPlausibleQuoteMove(100000000, 119000000), true);
  assert.equal(isPlausibleQuoteMove(100000000, 121000000), false);
  assert.equal(isPlausibleQuoteMove(null, 121000000), true);
});
