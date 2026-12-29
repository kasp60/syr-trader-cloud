const MICRO = 1_000_000n;

const positiveInteger = value => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? BigInt(number) : 0n;
};

// Returns PnL in major currency units (SYP for long, USD for short).
// Prices and quantities are stored as micro-units in D1.
export const summarizeOpenTradePnl = trades => {
  const scaledTotals = { SYP: 0n, USD: 0n };
  for (const trade of Array.isArray(trades) ? trades : []) {
    const entry = positiveInteger(trade.entryPriceMicro);
    const current = positiveInteger(trade.currentPriceMicro);
    const quantity = positiveInteger(trade.quantityMicro);
    if (!entry || !current || !quantity) continue;

    if (trade.direction === "long") {
      // (exit price - entry price) * base-asset quantity.
      scaledTotals.SYP += ((current - entry) * quantity) / MICRO;
    } else if (trade.direction === "short") {
      // Short positions are USD-margined: percentage move * USD notional.
      scaledTotals.USD += ((entry - current) * quantity) / entry;
    }
  }
  return {
    SYP: Number(scaledTotals.SYP) / 1_000_000,
    USD: Number(scaledTotals.USD) / 1_000_000
  };
};
