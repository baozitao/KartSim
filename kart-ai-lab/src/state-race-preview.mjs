import { createTechniqueEnvironment, HOLD_DRIFT_CENTERED, usesStockKeys } from './technique-environment.mjs';
import { guideAction } from './simulator.mjs';
import { wantsInstant } from './state-race-policy.mjs';
import { createRacingLineProbe } from './racing-line.mjs';

const envKeys=['now','elapsed','previousInput','steps','previousDistance','farthest','lastProgressAt','rewardSum','done','reason','lastAction'];
const vehicleKeys=['state','body','wheels','runtime','clock','trackEventEffectRequests','scratch','cameraRuntimeView',
  'driftVisualView','driftVisualScratch','giantObstacleLowHit','nitroSeamlessRequest'];
const coordinatorKeys=['previousPosition','input','schedule','route','pendingWarpNextRailLanding'];
const pick=(object,keys)=>Object.fromEntries(keys.map(key=>[key,object[key]]));

export function snapshotDrivingState(env) {
  const vehicle=pick(env.vehicle,vehicleKeys);
  const {roadDescriptor,railContactDescriptor,...wheels}=vehicle.wheels;
  vehicle.wheels=wheels;
  const state=structuredClone({state:pick(env,envKeys),vehicle,
    coordinator:pick(env.coordinator,coordinatorKeys),route:env.world.getRouteState(env.vehicle)});
  // Road descriptors belong to the track and retain the mesh graph. Only the
  // wheel contact fields change when a preview advances.
  return {...state,roadDescriptor,railContactDescriptor};
}

export function restoreDrivingState(env, snapshot) {
  const {roadDescriptor,railContactDescriptor,...state}=snapshot;
  const copy=structuredClone(state);
  Object.assign(copy.vehicle.wheels,{roadDescriptor,railContactDescriptor});
  for(const key of ['runtime','clock']) {
    Object.assign(env.vehicle[key],copy.vehicle[key]);
    delete copy.vehicle[key];
  }
  Object.assign(env,copy.state);
  Object.assign(env.vehicle,copy.vehicle);
  Object.assign(env.coordinator,copy.coordinator);
  env.world.routeStates.set(env.vehicle,copy.route);
}

function dense(input, weights, bias, output, tanh) {
  for(let j=0;j<output.length;j++) {
    let value=0;
    for(let i=0;i<input.length;i++) value+=input[i]*weights[i*output.length+j];
    value=Math.fround(Math.fround(value)+bias[j]);
    output[j]=tanh?Math.tanh(value):value;
  }
}

export function compileDrivingPolicy(checkpoint, guidance) {
  const [w1,b1,w2,b2,actor,bias]=checkpoint.weights.map(weight=>Float32Array.from(weight.values));
  const input=new Float32Array(28), hidden=new Float32Array(32), next=new Float32Array(32), scores=new Float32Array(12);
  return observation=>{
    input.set(observation);
    dense(input,w1,b1,hidden,true);
    dense(hidden,w2,b2,next,true);
    dense(next,actor,bias,scores,false);
    if(guidance) scores[guideAction(observation)]+=Math.fround(guidance);
    let best=0;
    for(let i=1;i<scores.length;i++) if(scores[i]>scores[best]) best=i;
    return best;
  };
}

export function miniReady(env) {
  return env.vehicle.runtime.driftLifecycleB50>0 && env.vehicle.state.boostTime<.3 &&
    env.vehicle.displaySpeedKmh()>150 && env.previousInput.forward>0;
}

const steerWithThrottle=action=>action===1||action===2?action:0;

export async function createRacePreview(config) {
  const forecast=await createTechniqueEnvironment(config);
  const stockKeys=usesStockKeys(config.vehicleSetup);
  forecast.record=()=>{};
  forecast.recordPose=()=>{};
  let overflow=0, earned=0;
  let previousLine, probeLine;
  const commit=forecast.vehicle.commitDriftGauge, accumulate=forecast.vehicle.accumulateDriftGauge;
  forecast.vehicle.accumulateDriftGauge=function(...args) {
    const before=this.runtime.pendingGauge, result=accumulate.apply(this,args);
    earned=Math.min(earned,before)+Math.max(0,this.runtime.pendingGauge-before);
    return result;
  };
  forecast.vehicle.commitDriftGauge=function(...args) {
    const runtime=this.runtime, pending=runtime.pendingGauge, previous=runtime.committedGauge;
    const result=commit.apply(this,args);
    overflow+=Math.max(0,Math.min(pending,earned)-Math.max(0,runtime.committedGauge-previous));
    earned=0;
    return result;
  };

  return (env,observation,base,predict,settings,preview,run)=>{
    if(run.miniPending) {
      run.miniPending=false;
      return [steerWithThrottle(base),1,true];
    }
    const opening = preview.launchTune && env.elapsed < 7200 && env.vehicle.runtime.resultBoosterCount === 0
      ? preview.launchTune : null;
    const canMini=preview.mini&&miniReady(env);
    if((env.elapsed<run.nextPreview&&!canMini)||env.vehicle.displaySpeedKmh()<=(opening?.minSpeed??150)) return [base,4];

    const runtime=env.vehicle.runtime, wall=Math.min(observation[20],observation[21],observation[22]);
    const corner=wall<preview.hazard||Math.abs(observation[10]-observation[8])>.13;
    const racingLine=preview.racingLine;
    if(racingLine&&racingLine!==previousLine) {
      probeLine=createRacingLineProbe(racingLine);
      previousLine=racingLine;
    }
    const ready=(runtime.physicsState===0&&runtime.speedSlots[0]===6)||
      (runtime.physicsState===3&&runtime.dualBoosterMode===1);
    const options=corner
      ? [[base,4],[0,4],[1,4],[2,4],[3,8],[4,8],[3,16],[4,16],[1,8],[2,8]]
      : [[base,4],[0,4],[3,8],[4,8]];
    if(stockKeys&&env.previousInput.rawDriftHeld)
      options.push([HOLD_DRIFT_CENTERED,3],[HOLD_DRIFT_CENTERED,6]);
    const sustained=stockKeys&&preview.sustainedDrift;
    const realizeFuel=Boolean(preview.fuelForecast);
    if(realizeFuel&&sustained&&runtime.driftGaugeWindow&&runtime.activeDrift) {
      const space=Math.max(0,Math.max(1,env.vehicle.tuning.driftMaxGauge)-runtime.committedGauge);
      if((env.nitroProvenance?.pendingEarnedGauge??0)>.72*space)
        options.push([0,2],[1,2],[2,2],[0,10],[1,10],[2,10]);
    }
    const needsNitro=env.vehicle.state.nitro<2||runtime.physicsState===0;
    if(sustained&&((env.vehicle.displaySpeedKmh()>178&&needsNitro&&runtime.driftDecay<=0)||runtime.activeDrift)) {
      const long=preview.longDriftFrames, short=Math.round(long*2/3);
      options.push([3,short],[4,short],[3,long],[4,long]);
    }
    if(ready) {
      options.push([5,4],[6,4],[7,4]);
      if(sustained&&needsNitro&&env.vehicle.displaySpeedKmh()>167) {
        const long=Math.round(preview.longDriftFrames*26/36), short=Math.round(preview.longDriftFrames/3);
        options.push([16,short],[17,short],[16,long],[17,long]);
      }
    }
    if(canMini) options.push([-1,2]);
    const linePressure=preview.linePressure??0;
    if(linePressure>0&&racingLine&&Math.abs(probeLine(env).lateral)>1.2&&env.vehicle.displaySpeedKmh()>160)
      options.push([0,8],[0,14],[1,12],[2,12],[1,18],[2,18]);

    if (opening) {
      options.push([0,2],[0,8],[1,3],[2,3],[1,8],[2,8]);
      if (runtime.driftDecay<=0||runtime.activeDrift) {
        for (const duration of opening.durations) options.push([3,duration],[4,duration]);
      }
      if (ready) options.push([5,2],[6,2],[7,2]);
    }

    let snapshot;
    const start=env.elapsed, startProgress=env.courseProgress(), crashes=runtime.resultCrashCount;
    const drive=(obs,action,frames)=>{
      if(wantsInstant(settings,obs,forecast.vehicle))
        forecast.vehicle.handleDrivingCommand({kind:'instant-acceleration'},{forward:1});
      return forecast.step(action,frames).observation;
    };
    const burst=obs=>{
      const released=drive(obs,11,1);
      return forecast.done?released:drive(released,steerWithThrottle(predict(released)),1);
    };
    const continueAction=obs=>{
      const candidate=predict(obs);
      if(!realizeFuel||candidate>2) return candidate;
      const vehicle=forecast.vehicle, r=vehicle.runtime;
      const ready=r.physicsState===0&&r.speedSlots[0]===6&&!r.speedSlotDisabled[0]||
        r.physicsState===3&&r.dualBoosterMode===1;
      const open=Math.min(obs[20],obs[21],obs[22])>.34&&Math.abs(obs[10])<.43;
      return ready&&open&&vehicle.displaySpeedKmh()>=165?candidate+5:candidate;
    };
    let chosen=options[0], best=-Infinity;
    const tried=new Set();
    const cache=run.forecastCache;
    const horizon = opening?.horizon ?? preview.horizon;
    for(const option of options) {
      const key=option[0]*64+option[1];
      if(tried.has(key)) continue;
      tried.add(key);
      const cacheKey=cache?`${run.forecastPath}:${horizon}:${Number(preview.mini)}:${Number(realizeFuel)}:${key}`:'';
      let outcome=cache?.leaves.get(cacheKey);
      if(!outcome) {
        overflow=0;
        earned=env.nitroProvenance?.pendingEarnedGauge??0;
        snapshot??=snapshotDrivingState(env);
        restoreDrivingState(forecast,snapshot);
        const [action,frames]=option;
        let obs=action<0?burst(observation):drive(observation,action,frames);
        while(!forecast.done&&forecast.elapsed-start<horizon) {
          const left=Math.round((horizon-forecast.elapsed+start)/16);
          if(preview.mini&&(action===3||action===4||action===16||action===17)&&left>=2&&miniReady(forecast)) obs=burst(obs);
          else {
            const cadence=realizeFuel?(preview.mini?12:8):(preview.mini?16:12);
            obs=drive(obs,continueAction(obs),Math.min(cadence,left));
          }
        }
        const vehicle=forecast.vehicle;
        const boosting=[3,4,10].includes(vehicle.runtime.physicsState);
        const chargeInUse=boosting ? vehicle.state.boostTime*1000/vehicle.tuning.normalBoosterTime : 0;
        const capacity=Math.max(1,vehicle.tuning.driftMaxGauge);
        const recoverable=realizeFuel?Math.max(0,Math.min(earned,capacity-vehicle.runtime.committedGauge))/capacity:0;
        const sprays=realizeFuel?Math.max(0,vehicle.runtime.resultBoosterCount-runtime.resultBoosterCount):0;
        const line=racingLine?probeLine(forecast):null;
        const lineCost=line?Math.min(9,Math.abs(line.lateral+.13*line.sideVelocity)):0;
        outcome={advance:forecast.courseProgress()-startProgress,speed:vehicle.displaySpeedKmh(),
          stock:vehicle.state.nitro+vehicle.mainGaugeRatio(),chargeInUse,recoverable,sprays,lineCost,overflow:overflow/capacity,
          walls:vehicle.runtime.resultCrashCount-crashes,failed:forecast.done&&forecast.reason!=='finished'};
        cache?.leaves.set(cacheKey,outcome);
      }
      const stock=outcome.stock+preview.remaining*outcome.chargeInUse+(opening?.pending??.22)*outcome.recoverable;
      const score=outcome.advance+outcome.speed*.22+(opening?.fuel??preview.fuel)*stock+outcome.sprays*(opening?.used??.65)
        -linePressure*outcome.lineCost-preview.overflow*outcome.overflow-preview.wall*outcome.walls-(outcome.failed?500:0);
      if(score>best+1e-7) { best=score; chosen=option; }
    }
    run.nextPreview=env.elapsed+(opening ? opening.cooldown : (preview.cooldown+(corner?0:160)));
    if(chosen[0]>=0) return chosen;
    run.miniPending=true;
    return [11,1];
  };
}
