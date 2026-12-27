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

export function normalizeBinanceTicker(payload, now = Date.now()) {
  const tick = payload?.data ?? payload;
  if (!tick || String(tick.s || "").toUpperCase() !== "BTCUSDT") return null;
  const bid = Number(tick.b), ask = Number(tick.a);
  const eventAt = Number(tick.E ?? tick.T);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid ||
      !Number.isFinite(eventAt) || eventAt <= 0 || eventAt > now + 30000 ||
      now - eventAt > 30000) return null;
  const bidMicro = Math.round(bid * 1e6), askMicro = Math.round(ask * 1e6);
  const midMicro = Math.round(((bid + ask) / 2) * 1e6);
  if (![bidMicro, askMicro, midMicro].every(Number.isSafeInteger) ||
      bidMicro <= 0 || askMicro < bidMicro || midMicro <= 0) return null;
  return {
    bidMicro, askMicro, midMicro,
    providerTimestamp: new Date(eventAt).toISOString(),
    source: "binance_spot_btcusdt"
  };
}
