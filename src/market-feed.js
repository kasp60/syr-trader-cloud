export function isExecutableMarketQuote(quote, now = Date.now(), maxAgeMs = 5 * 60 * 1000) {
  if (!quote || !["biquote", "bybit_spot_btcusdt"].includes(String(quote.source || ""))) return false;
  const providerAt = Date.parse(String(quote.providerTimestamp || ""));
  const bid = Number(quote.bidMicro), ask = Number(quote.askMicro), mid = Number(quote.midMicro);
  return Number.isFinite(providerAt) && providerAt <= now + 30000 && now - providerAt <= maxAgeMs &&
    [bid, ask, mid].every(Number.isSafeInteger) && bid > 0 && ask >= bid && mid > 0;
}

export function isFreshProviderTimestamp(timestamp, now = Date.now(), maxAgeMs = 30000) {
  const providerAt = Date.parse(String(timestamp || ""));
  return Number.isFinite(providerAt) && providerAt <= now + 30000 && now - providerAt <= maxAgeMs;
}

export function isPlausibleQuoteMove(previousMidMicro, nextMidMicro, maxChange = 0.20) {
  const previous = Number(previousMidMicro), next = Number(nextMidMicro);
  if (!Number.isFinite(previous) || previous <= 0) return Number.isFinite(next) && next > 0;
  const change = Math.abs(next - previous) / previous;
  return Number.isFinite(change) && change <= maxChange;
}

export function normalizeBybitTicker(payload, now = Date.now()) {
  const data = Array.isArray(payload?.data) ? payload.data[0] : payload?.data;
  const symbol = String(data?.symbol || String(payload?.topic || "").split(".").at(-1) || "").toUpperCase();
  const bid = Number(data?.bid1Price), ask = Number(data?.ask1Price);
  const eventAt = Number(payload?.ts);
  if (symbol !== "BTCUSDT" || !Number.isFinite(bid) || !Number.isFinite(ask) ||
      bid <= 0 || ask < bid || !Number.isFinite(eventAt) || eventAt <= 0 ||
      eventAt > now + 30000 || now - eventAt > 30000) return null;
  const bidMicro = Math.round(bid * 1e6), askMicro = Math.round(ask * 1e6);
  const midMicro = Math.round(((bid + ask) / 2) * 1e6);
  if (![bidMicro, askMicro, midMicro].every(Number.isSafeInteger) ||
      bidMicro <= 0 || askMicro < bidMicro || midMicro <= 0) return null;
  return {
    bidMicro, askMicro, midMicro,
    providerTimestamp: new Date(eventAt).toISOString(),
    source: "bybit_spot_btcusdt"
  };
}
