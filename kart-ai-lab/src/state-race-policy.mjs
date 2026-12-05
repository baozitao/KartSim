export const STATE_RACE_MODE = 'state-race-v1';

const fields = [
  ['instantGauge', 0, 1000, 200],
  ['instantMin', 0, 250, 30],
  ['instantMax', 160, 999, 25],
  ['instantAngle', 0.08, 2, 0.28],
];

export const defaultStateRace = Object.freeze({
  instantGauge: 0, instantMin: 0, instantMax: 999, instantAngle: 2,
});

export function validateStateRace(settings) {
  if (!settings || fields.some(([key,min,max]) => !Number.isFinite(settings[key]) ||
      settings[key]<min || settings[key]>max) || settings.instantMax<settings.instantMin) {
    throw new Error('无效的 EX 策略参数');
  }
  return Object.fromEntries(fields.map(([key]) => [key,settings[key]]));
}

export function wantsInstant(settings, observation, vehicle) {
  const { runtime, tuning } = vehicle;
  return tuning.instAccelGaugeLength>0 && !runtime.instantAccelerationActive &&
    runtime.instantGauge>=Math.max(tuning.instAccelGaugeMinUsable,settings.instantGauge) &&
    runtime.cachedDisplaySpeedKmh>=settings.instantMin && runtime.cachedDisplaySpeedKmh<=settings.instantMax &&
    Math.abs(observation[10])<=settings.instantAngle;
}

export function perturbStateRace(checkpoint, random, iteration) {
  const candidate=structuredClone(checkpoint);
  const scale=[.045,.09,.16,.028][iteration%4];
  if (iteration%6===0) {
    const [key,min,max,width]=fields[Math.floor(random.next()*fields.length)];
    const current=candidate.stateRace[key];
    const ordinaryMax=key==='instantMax'?350:key==='instantAngle'?1:max;
    const value=(current>ordinaryMax?ordinaryMax:current)+(random.next()*2-1)*width;
    candidate.stateRace[key]=Math.min(max,Math.max(min,value));
    if (key==='instantMin') candidate.stateRace.instantMin=Math.min(candidate.stateRace.instantMin,candidate.stateRace.instantMax);
    if (key==='instantMax') candidate.stateRace.instantMax=Math.max(candidate.stateRace.instantMin,candidate.stateRace.instantMax);
  } else {
    const {values}=candidate.policy.weights[iteration%2?5:4];
    for (let i=0;i<(iteration%2?1:8);i++) values[Math.floor(random.next()*values.length)]+=(random.next()*2-1)*scale;
  }
  return candidate;
}
