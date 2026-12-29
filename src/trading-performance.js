const MICRO = 1_000_000n;

const positiveInteger = value => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? BigInt(number) : 0n;
};

// All instruments are USD-quoted and every position is USD-margined.
// Long and short PnL therefore use the same USD price-difference calculation.
export const summarizeOpenTradePnl = trades => {
  let usdMicro = 0n;
  for (const trade of Array.isArray(trades) ? trades : []) {
    const entry = positiveInteger(trade.entryPriceMicro);
    const current = positiveInteger(trade.currentPriceMicro);
    const quantity = positiveInteger(trade.quantityMicro);
    if (!entry || !current || !quantity) continue;

    const move = trade.direction === "long"
      ? current - entry
      : trade.direction === "short"
        ? entry - current
        : 0n;
    usdMicro += (move * quantity) / MICRO;
  }
  return {
    USD: Number(usdMicro) / 1_000_000,
    SYP: 0
  };
};
