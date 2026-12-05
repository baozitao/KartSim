import { KartEnvironment, ACTIONS } from './simulator.mjs';
import { createTechniqueEnvironment, TECHNIQUE_ACTIONS, STOCK_KEY_ACTIONS, STOCK_BLACK_KNIGHT_SETUP } from './technique-environment.mjs';
import { FRESH_NITRO_MODE, longDrifts, boostedPhysics, movementReward, practiceStarts, usesFreshPolicy, CONTINUOUS_NITRO_MODE } from './fresh-nitro.mjs';
import { NitroCycle } from './nitro-cycle.mjs';
import { MATCHED_DRIFT_MODE, NitroProvenance } from './matched-drift.mjs';
import { isStateRaceMode, STATE_PREVIEW_MODE } from './state-race-policy.mjs';
import { DriftTelemetry } from './drift-telemetry.mjs';

// Instrument the environment without changing its physics or checkpoint fingerprint.
// Each row covers the actual interval for one decision, including a shortened finish.
export async function createRecordedEnvironment(config) {
  const stateRace=isStateRaceMode(config.trainingMode);
  const preview=config.trainingMode===STATE_PREVIEW_MODE;
  const matched=config.trainingMode===MATCHED_DRIFT_MODE;
  const continuous=config.trainingMode===CONTINUOUS_NITRO_MODE;
  const fresh=matched||usesFreshPolicy(config.trainingMode);
  const provenance=(matched||continuous||stateRace)?new NitroProvenance():null;
  provenance?.reset();
  const env = await (fresh||preview?createTechniqueEnvironment(config):KartEnvironment.create(config));
  if(provenance) env.nitroProvenance=provenance;
  const actions=fresh ? [...TECHNIQUE_ACTIONS,...longDrifts.map(({action,frames})=>({
    ...TECHNIQUE_ACTIONS[action],name:`${TECHNIQUE_ACTIONS[action].name} · ${frames*16}ms`}))] :
    config.vehicleSetup===STOCK_BLACK_KNIGHT_SETUP ? STOCK_KEY_ACTIONS : ACTIONS;
  let nitro=null,drift=null,stepCharge=0,sprayCount=0,frameCharge=0,practiceWindow=0;
  if(fresh&&!continuous) env.practiceStarts=practiceStarts(env.track,env.world);
  if(fresh||stateRace) {
    if(fresh) env.signature={...env.signature,rules:FRESH_NITRO_MODE,observation:'route-boost-32-v1',action:'kart-22-duration-v1',actionFrames:'4/12/24'};
    nitro=new NitroCycle(); drift=new DriftTelemetry();
    const vehicle=env.vehicle, recordPose=env.recordPose.bind(env), observe=env.observe.bind(env);
    if(provenance) {
      const commit=vehicle.commitDriftGauge, passive=vehicle.accumulateSpeedGauge, inventory=vehicle.updateModeInventory;
      vehicle.commitDriftGauge=function(...args) {
        const before=this.runtime.committedGauge, pending=this.runtime.pendingGauge;
        const value=commit.apply(this,args);
        provenance.commit(this.runtime.committedGauge-before,pending,provenance.pendingEarnedGauge);
        return value;
      };
      vehicle.accumulateSpeedGauge=function(...args) {
        const before=this.runtime.committedGauge;
        const value=passive.apply(this,args);
        provenance.passiveGaugeCommitted+=Math.max(0,this.runtime.committedGauge-before);
        return value;
      };
      vehicle.updateModeInventory=function(...args) {
        provenance.consume(this.runtime.resultBoosterCount);
        const stock=this.state.nitro;
        const full=inventory.apply(this,args);
        if(full) provenance.fill(this.state.nitro>stock,this.tuning.driftMaxGauge);
        return full;
      };
    }
    const accumulate=vehicle.accumulateDriftGauge;
    vehicle.accumulateDriftGauge=function(...args) {
      const before=this.runtime.pendingGauge;
      const value=accumulate.apply(this,args);
      const gain=Math.max(0,this.runtime.pendingGauge-before);
      provenance?.accumulate(before,gain);
      frameCharge+=gain;
      return value;
    };
    if(fresh) env.observe=()=>{
      const r=vehicle.runtime, physics=r.physicsState;
      return [...observe(), Math.min(1,vehicle.state.boostTime/4),
        (physics===0||physics===18)&&r.speedSlots[0]===6&&!r.speedSlotDisabled[0]?1:0,
        env.previousInput.rawDriftHeld?1:0,r.driftGaugeWindow?1:0];
    };
    env.recordPose=()=>{
      recordPose();
      const r=vehicle.runtime;
      if(r.resultBoosterCount>sprayCount) {
        drift.spray(env.elapsed,r.resultCrashCount);
        sprayCount=r.resultBoosterCount;
      }
      const high=frameCharge>0&&vehicle.displaySpeedKmh()>=150;
      const boosted=boostedPhysics(r.physicsState);
      const driftVisible=Boolean(env.poses.at(-1)?.[8]&128);
      drift.frame(env.elapsed,r.resultCrashCount,frameCharge,high,boosted,driftVisible);
      if(high) stepCharge+=frameCharge;
      frameCharge=0;
      nitro.frame(env.elapsed,boosted);
    };
    const result=env.result.bind(env);
    env.result=()=>({...result(),...nitro.summary(),...drift.summary(),nitro:vehicle.runtime.resultBoosterCount,
      ...(provenance?.summary()??{})});
  }
  const timePenalty = config.timePenaltyPerSecond ?? (continuous ? 0.37 : undefined);
  const reset = env.reset.bind(env), step = env.step.bind(env), replay = env.replay.bind(env);
  const handleCommand = env.vehicle.handleDrivingCommand;
  let samples = [], commands = [], startOffset = 0, captureAt = null;
  env.vehicle.handleDrivingCommand = function(command, input) {
    if (captureAt !== null) commands.push({ timeMs: captureAt, ...command });
    if((fresh||stateRace)&&command.kind==='drift-start') drift.attempt();
    return handleCommand.call(this, command, input);
  };
  env.reset = (offset = 0, practice) => {
    samples = []; commands = []; startOffset = offset;
    if(fresh||stateRace){nitro=new NitroCycle();drift=new DriftTelemetry();stepCharge=0;sprayCount=0;frameCharge=0;}
    provenance?.reset(practice?.stock??0);
    practiceWindow=practice?.trainingWindowMs??0;
    const observation=reset(offset);
    if(!fresh||!practice) return observation;
    const {vehicle,world}=env, {position,forward}=practice;
    vehicle.reset(position.x+forward.z*offset,position.y+0.3,
      position.z-forward.x*offset,Math.atan2(forward.x,forward.z));
    world.resetRouteState(vehicle,vehicle.body.position);
    const route=world.getRouteState(vehicle);
    world.routeStates.set(vehicle,{...route,section:practice.section,lap:1,completedDistance:practice.completedDistance});
    world.refreshRouteProjection(vehicle,vehicle.body.position);
    env.coordinator=new env.r.NormalRaceCoordinator('training',world,vehicle,undefined,
      {isSoloMode:value=>value==='training',isMultiplayerMode:()=>false});
    env.coordinator.run(env.now,env.previousInput);
    vehicle.body.linearVelocity.x=forward.x*practice.speed;
    vehicle.body.linearVelocity.z=forward.z*practice.speed;
    vehicle.runtime.speedSlots.splice(0,2,practice.stock>0?6:-1,-1);
    vehicle.runtime.speedSlotDisabled.fill(false);
    vehicle.state.nitro=practice.stock;
    vehicle.runtime.committedGauge=vehicle.tuning.driftMaxGauge*practice.gauge;
    vehicle.updatePublicGauge();
    env.previousDistance=env.farthest=env.courseProgress();
    env.frames=[]; env.poses=[]; env.recordPose(); env.record();
    return env.observe();
  };
  env.discardRecording=()=>{ env.frames.length=0; env.poses.length=0; samples.length=0; commands.length=0; };
  env.step = (action, instant=false, frames=4, startBooster=false) => {
    const start = env.elapsed;
    captureAt = start;
    try {
      if (startBooster && preview && config.vehicleSetup === STOCK_BLACK_KNIGHT_SETUP &&
          start <= 100 && actions[action]?.forward && !env.previousInput.forward &&
          env.vehicle.runtime.physicsState === 0) {
        env.vehicle.startRaceBooster();
        commands.push({ timeMs: start, kind: 'start-race-booster' });
      }
      if(stateRace&&instant) env.vehicle.handleDrivingCommand({kind:'instant-acceleration'},{forward:1});
      const extended=fresh?longDrifts[action-TECHNIQUE_ACTIONS.length]:null;
      const distance=fresh?env.previousDistance:0, beforeBoost=fresh?nitro.boostedMs:0;
      stepCharge=0;
      let result = extended ? step(extended.action,extended.frames) : step(action,frames);
      env.lastAction=action;
      if(fresh) {
        const dt=env.elapsed-start;
        const adjustment=continuous ? 0 : movementReward({advance:env.previousDistance-distance,dt,charge:stepCharge,
          gauge:env.vehicle.tuning.driftMaxGauge,boostedMs:nitro.boostedMs-beforeBoost,speedKmh:env.vehicle.displaySpeedKmh()});
        env.rewardSum+=adjustment;
        if(!env.done&&practiceWindow&&env.elapsed>=practiceWindow) {
          env.done=true; env.reason='practice-window';
        }
        result={...result,done:env.done,reward:result.reward+adjustment,span:dt/64,truncated:env.reason==='timeout'||env.reason==='practice-window',
          ...(env.done?{result:env.result()}:{})};
      }
      if (timePenalty !== undefined) {
        // Replace the simulator's legacy per-decision penalty with elapsed race time.
        const adjustment = 0.006 - timePenalty * (env.elapsed - start) / 1000;
        result.reward += adjustment;
        env.rewardSum += adjustment;
        if (result.result) result.result.reward = env.rewardSum;
      }
      samples.push([start, env.elapsed, action]);
      return result;
    } finally { captureAt = null; }
  };
  env.replay = (includePoses = true) => ({ ...replay(includePoses),
    ...((fresh||stateRace)?{actions:actions.map(a=>a.name),techniques:{...nitro.summary(),...drift.summary(),
      nitro:env.vehicle.runtime.resultBoosterCount,...(provenance?.summary()??{})}}:{}),
    controls: {
      format: 'kart-ai-controls-v1', source: 'simulator-decisions', complete: includePoses,
      startOffset, columns: ['startMs', 'endMs', 'actionId'],
      definitions: actions.map((a, id) => ({ id, name: a.name, forward: a.forward || 0,
        reverse: a.reverse || 0, steer: a.steer, drift: !!a.drift, boost: !!a.boost })),
      samples: includePoses ? samples.slice() : samples.slice(-600),
      commands: includePoses ? commands.slice() : commands.filter(c => c.timeMs >= (samples.at(-600)?.[0] ?? 0)),
    } });
  return env;
}
