const DEFAULT_MAX_DEVIATION_MICRO = 500_000;
const CENT_MICRO = 10_000;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export const nextMarketPrice = ({
  previous, reference, lowerBound, upperBound,
  volatilityBps = 80, driftBps = 0, pressureBps = 0,
  magnitudeSample, directionSample
}) => {
  const current=Number(previous),anchor=Number(reference),volatility=Number(volatilityBps);
  const drift=Number(driftBps),pressure=Number(pressureBps);
  const magnitudeRoll=Number(magnitudeSample),directionRoll=Number(directionSample);
  const custom=lowerBound!==undefined||upperBound!==undefined;
  if(!Number.isSafeInteger(current)||current<=0||!Number.isSafeInteger(anchor)||anchor<=0||
    !Number.isFinite(volatility)||volatility<1||volatility>2000||
    !Number.isFinite(drift)||!Number.isFinite(pressure)||
    !Number.isFinite(magnitudeRoll)||magnitudeRoll<0||magnitudeRoll>=1||
    !Number.isFinite(directionRoll)||directionRoll<0||directionRoll>=1||
    (custom&&(!Number.isSafeInteger(Number(lowerBound))||!Number.isSafeInteger(Number(upperBound))||
      Number(lowerBound)<=0||Number(upperBound)<=Number(lowerBound))))throw new RangeError("invalid market movement inputs");
  const lower=custom?Math.round(Number(lowerBound)/CENT_MICRO)*CENT_MICRO:Math.round(anchor/CENT_MICRO)*CENT_MICRO;
  const upper=custom?Math.round(Number(upperBound)/CENT_MICRO)*CENT_MICRO:lower+DEFAULT_MAX_DEVIATION_MICRO;
  if(upper-lower<CENT_MICRO)throw new RangeError("market price band must be at least one piastre wide");
  const width=upper-lower;
  const boundedCurrent=clamp(Math.round(current/CENT_MICRO)*CENT_MICRO,lower,upper);
  const maxStep=Math.floor(clamp(Math.round(volatility*5_000),CENT_MICRO,Math.min(450_000,width))/CENT_MICRO)*CENT_MICRO;
  const minStep=Math.min(30_000,Math.max(CENT_MICRO,Math.floor(maxStep/4/CENT_MICRO)*CENT_MICRO));
  const stepCount=Math.max(1,Math.floor((maxStep-minStep)/CENT_MICRO)+1);
  const magnitude=minStep+Math.floor(magnitudeRoll*stepCount)*CENT_MICRO;
  const midpoint=lower+width/2;
  const positionBias=clamp((midpoint-boundedCurrent)/(width/2),-1,1)*0.25;
  const configuredBias=clamp((drift+pressure)/10_000,-0.15,0.15);
  const probabilityUp=clamp(0.5+positionBias+configuredBias,0.1,0.9);
  let direction=directionRoll<probabilityUp?1:-1;
  let available=direction>0?upper-boundedCurrent:boundedCurrent-lower;
  if(available<=0){direction*=-1;available=direction>0?upper-boundedCurrent:boundedCurrent-lower;}
  return boundedCurrent+direction*Math.min(magnitude,available);
};
