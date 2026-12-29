const MAX_SAFE=BigInt(Number.MAX_SAFE_INTEGER);
const PRICE_SCALE=1000000000000n;
const SHORT_SCALE=1000000000000n;
export const calculateCrossMarginPosition = (positions,equityMinor) => {
  if(!Array.isArray(positions)||positions.length===0)throw new Error("Cross margin requires at least one open position");
  const equity=BigInt(equityMinor);
  if(equity<=0n||equity>MAX_SAFE)throw new Error("Invalid cross-margin wallet equity");
  const direction=String(positions[0]?.direction||"").toLowerCase();
  if(direction!=="long"&&direction!=="short")throw new Error("Invalid cross-margin direction");
  let totalQuantity=0n,weightedEntry=0n,shortBase=0n,shortSlope=0n;
  for(const position of positions){
    const side=String(position.direction||"").toLowerCase();
    const entry=BigInt(position.entryPriceMicro),quantity=BigInt(position.quantityMicro);
    if(side!==direction||entry<=0n||quantity<=0n)throw new Error("Cross-margin positions must share a valid direction");
    totalQuantity+=quantity;
    if(direction==="long")weightedEntry+=entry*quantity;
    else{
      shortBase+=quantity*100n;
      shortSlope+=(quantity*100n*SHORT_SCALE)/entry;
    }
  }
  if(totalQuantity<=0n||totalQuantity>MAX_SAFE)throw new Error("Cross-margin quantity is outside the safe range");
  let liquidation;
  if(direction==="long"){
    const remaining=weightedEntry-equity*PRICE_SCALE;
    liquidation=remaining>0n?remaining/totalQuantity:1n;
  }else{
    if(shortSlope<=0n)throw new Error("Invalid short cross-margin exposure");
    const numerator=(shortBase+equity*1000000n)*SHORT_SCALE;
    liquidation=(numerator+shortSlope-1n)/shortSlope;
  }
  if(liquidation<=0n)liquidation=1n;
  if(liquidation>MAX_SAFE)throw new Error("Cross-margin liquidation price exceeds safe range");
  return {direction,liquidationPriceMicro:Number(liquidation),equityMinor:Number(equity),positionCount:positions.length};
};
