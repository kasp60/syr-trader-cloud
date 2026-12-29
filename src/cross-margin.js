export const calculateCrossMarginPosition = (entryPriceMicro,direction,marginMinor,leverage,equityMinor,totalNotionalMinor) => {
  const entry=BigInt(entryPriceMicro),margin=BigInt(marginMinor),lev=BigInt(leverage),equity=BigInt(equityMinor),total=BigInt(totalNotionalMinor);
  if(entry<=0n||margin<=0n||lev<=0n||equity<=0n||total<=0n||!["long","short"].includes(direction))throw new Error("Invalid cross-margin inputs");
  const ownNotional=margin*lev,lossBudget=equity*ownNotional/total,distance=entry*lossBudget/ownNotional;
  const liquidation=direction==="long"?(entry>distance?entry-distance:1n):entry+distance;
  if(liquidation>BigInt(Number.MAX_SAFE_INTEGER)||lossBudget>BigInt(Number.MAX_SAFE_INTEGER))throw new Error("Cross-margin value exceeds safe range");
  return {liquidationPriceMicro:Number(liquidation),lossBudgetMinor:Number(lossBudget)};
};
