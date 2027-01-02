import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBybitTicker, isFreshProviderTimestamp, isPlausibleQuoteMove, isExecutableMarketQuote } from "../src/market-feed.js";

test("normalizes Bybit BTCUSDT spot ticker into the existing BTC/USD quote shape", () => {
  const quote = normalizeBybitTicker({
    topic: "tickers.BTCUSDT", ts: 1798400000000, type: "snapshot",
    data: { symbol: "BTCUSDT", bid1Price: "87000.10", ask1Price: "87000.30", lastPrice: "87000.20" }
  }, 1798400001000);
  assert.equal(quote.bidMicro, 87000100000);
  assert.equal(quote.askMicro, 87000300000);
  assert.equal(quote.midMicro, 87000200000);
  assert.equal(quote.source, "bybit_spot_btcusdt");
  assert.equal(quote.providerTimestamp, new Date(1798400000000).toISOString());
});

test("accepts Bybit ticker data arrays and rejects other symbols, invalid spreads, and stale ticks", () => {
  assert.ok(normalizeBybitTicker({ topic: "tickers.BTCUSDT", ts: 1798400000000, data: [{ symbol: "BTCUSDT", bid1Price: "2", ask1Price: "3" }] }, 1798400001000));
  assert.equal(normalizeBybitTicker({ topic: "tickers.ETHUSDT", ts: 1798400000000, data: { symbol: "ETHUSDT", bid1Price: "1", ask1Price: "2" } }, 1798400001000), null);
  assert.equal(normalizeBybitTicker({ topic: "tickers.BTCUSDT", ts: 1798400000000, data: { symbol: "BTCUSDT", bid1Price: "2", ask1Price: "1" } }, 1798400001000), null);
  assert.equal(normalizeBybitTicker({ topic: "tickers.BTCUSDT", ts: 1798399900000, data: { symbol: "BTCUSDT", bid1Price: "2", ask1Price: "3" } }, 1798400001000), null);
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

test("trade execution requires a fresh, complete quote from an active provider", () => {
  const now = 1798400001000;
  const base = {
    bidMicro: 1000000, askMicro: 1001000, midMicro: 1000500,
    providerTimestamp: new Date(now - 1000).toISOString(), source: "biquote"
  };
  assert.equal(isExecutableMarketQuote(base, now), true);
  assert.equal(isExecutableMarketQuote({ ...base, source: "biquote_closed" }, now), false);
  assert.equal(isExecutableMarketQuote({ ...base, providerTimestamp: new Date(now - 300001).toISOString() }, now), false);
  assert.equal(isExecutableMarketQuote({ ...base, providerTimestamp: new Date(now + 30001).toISOString() }, now), false);
  assert.equal(isExecutableMarketQuote({ ...base, bidMicro: 0 }, now), false);
  assert.equal(isExecutableMarketQuote({ ...base, source: "bybit_spot_btcusdt" }, now), true);
});
