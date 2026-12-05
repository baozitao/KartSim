import { validateFuelForecast, validatePaceForecast } from './fuel-forecast.mjs';
import { validateRacingLine } from './racing-line.mjs';

export const STATE_RACE_MODE = 'state-race-v1';
export const STATE_PREVIEW_MODE = 'state-race-preview-v1';
export const isStateRaceMode=mode=>mode===STATE_RACE_MODE||mode===STATE_PREVIEW_MODE;
export const defaultPreview=Object.freeze({horizon:1616,hazard:.7,cooldown:368,fuel:16,wall:40,mini:true,
  overflow:14,remaining:.75,sustainedDrift:false,longDriftFrames:36,startBooster:false,adaptiveStyle:false});
const previewFields=[['horizon',640,1920,256],['hazard',.4,.9,.14],['cooldown',160,640,128],
  ['fuel',3,55,15],['wall',10,80,20],['overflow',0,40,12],['remaining',0,1.2,.3],['longDriftFrames',20,48,10]];

function validateBranchSearch(settings, racingLine) {
  const {stride,lookahead,searchWidth,styles,wallMs,fuelMs,mix}=settings??{};
  if (![[stride,100,350],[lookahead,400,900],[searchWidth,2,5],[styles,4,racingLine?7:6]]
    .every(([value,min,max])=>Number.isInteger(value)&&value>=min&&value<=max) ||
    searchWidth>styles || ![[wallMs,0,600],[fuelMs,0,600],[mix,0,1]]
      .every(([value,min,max])=>Number.isFinite(value)&&value>=min&&value<=max)) {
    throw new Error('无效的多阶段驾驶搜索参数');
  }
  return {stride,lookahead,searchWidth,styles,wallMs,fuelMs,mix};
}

function validateLaunchTune(options) {
  const { minSpeed, fuel, pending, cooldown, horizon, durations, used } = options ?? {};
  const ranges = [[minSpeed, 60, 220], [fuel, 3, 55], [pending, 0, 1],
    [cooldown, 80, 640], [horizon, 640, 2400], [used, 0, 10]];
  if (ranges.some(([value, min, max]) => !Number.isFinite(value) || value < min || value > max) ||
      cooldown % 16 || horizon % 16 ||
      !Array.isArray(durations) || durations.length < 1 || durations.length > 8 ||
      durations.some(frames => !Number.isInteger(frames) || frames < 2 || frames > 48)) {
    throw new Error('无效的起步漂移策略参数');
  }
  return { minSpeed, fuel, pending, cooldown, horizon, durations, used };
}

export function validatePreview(input) {
  const settings=input?{overflow:0,remaining:0,longDriftFrames:defaultPreview.longDriftFrames,...input}:null;
  if(!settings||previewFields.some(([key,min,max])=>!Number.isFinite(settings[key])||settings[key]<min||settings[key]>max))
    throw new Error('无效的物理预演参数');
  if(settings.horizon%16||settings.cooldown%16||!Number.isInteger(settings.longDriftFrames))
    throw new Error('预演时间必须与物理帧对齐');
  if([settings.mini,settings.sustainedDrift,settings.startBooster,settings.adaptiveStyle]
    .some(value=>value!==undefined&&typeof value!=='boolean'))
    throw new Error('无效的预演技巧选项');
  if(settings.fuelForecast!==undefined&&!settings.adaptiveStyle)
    throw new Error('前方集气预测需要启用实时驾驶策略');
  if(settings.paceForecast!==undefined&&settings.fuelForecast===undefined)
    throw new Error('路段耗时预测需要集气预测');
  if(settings.branchSearch!==undefined&&settings.paceForecast===undefined)
    throw new Error('多阶段驾驶搜索需要路段耗时预测');
  if(settings.racingLine!==undefined&&settings.branchSearch===undefined)
    throw new Error('几何走线需要多阶段驾驶搜索');
  return {...Object.fromEntries(previewFields.map(([key])=>[key,settings[key]])),
    mini:settings.mini??false,sustainedDrift:settings.sustainedDrift??false,startBooster:settings.startBooster??false,
    adaptiveStyle:settings.adaptiveStyle??false,
    ...(settings.fuelForecast===undefined?{}:{fuelForecast:validateFuelForecast(settings.fuelForecast)}),
    ...(settings.paceForecast===undefined?{}:{paceForecast:validatePaceForecast(settings.paceForecast)}),
    ...(settings.branchSearch===undefined?{}:{branchSearch:validateBranchSearch(settings.branchSearch,settings.racingLine)}),
    ...(settings.racingLine===undefined?{}:{racingLine:validateRacingLine(settings.racingLine)}),
    ...(settings.launchTune===undefined?{}:{launchTune:validateLaunchTune(settings.launchTune)})};
}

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
  if(candidate.preview&&iteration===0&&candidate.preview.overflow===0&&candidate.preview.remaining===0) {
    candidate.preview.overflow=defaultPreview.overflow;
    candidate.preview.remaining=defaultPreview.remaining;
  } else if(candidate.preview&&iteration%3!==2) {
    const [key,min,max,width]=previewFields[iteration%previewFields.length];
    const value=candidate.preview[key]+(random.next()*2-1)*width;
    const aligned=['horizon','cooldown'].includes(key)?Math.round(value/16)*16:
      key==='longDriftFrames'?Math.round(value):value;
    candidate.preview[key]=Math.min(max,Math.max(min,aligned));
  } else if (iteration%6===0) {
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


export function archiveRace(archive, policy, result) {
  if(!result?.completed||!(result.timeMs>0)||!Number.isFinite(result.highSpeedMs)||
      !Number.isFinite(result.nitro)||!Number.isFinite(result.collisions)) return false;
  const pace=Math.min(19,Math.floor(20*result.highSpeedMs/result.timeMs));
  const nitro=Math.floor(result.nitro/2);
  const collision=Math.floor(result.collisions/2);
  const key=`${pace}:${nitro}:${collision}`;
  if(archive.get(key)?.result.timeMs<=result.timeMs) return false;
  archive.set(key,{policy,result});
  return true;
}
