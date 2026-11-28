const isFinitePositive = value => Number.isFinite(Number(value)) && Number(value) > 0;

export const summarizeOpenTradePnl = trades => {
  const totals = { SYP: 0, USD: 0 };
  for (const trade of Array.isArray(trades) ? trades : []) {
    const asset = trade.marginAssetSymbol === "USD" ? "USD" : "SYP";
    const entry = Number(trade.entryPriceMicro) / 1_000_000;
    const current = Number(trade.currentPriceMicro) / 1_000_000;
    const quantity = Number(trade.quantityMicro) / 1_000_000;
    if (!isFinitePositive(entry) || !isFinitePositive(current) || !isFinitePositive(quantity)) continue;
    const pnl = trade.direction === "long"
      ? (current - entry) * quantity
      : trade.direction === "short"
        ? ((entry - current) / entry) * quantity
        : 0;
    if (Number.isFinite(pnl)) totals[asset] += pnl;
  }
  return totals;
};
