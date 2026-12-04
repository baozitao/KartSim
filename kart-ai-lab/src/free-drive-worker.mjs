import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { atomicJson, readJson, taskDir } from './storage.mjs';
import { assertCompatible, Random, summarizeEvaluation } from './policy.mjs';
import { TechniqueDriver } from './techniques.mjs';
import { NITRO_MODE, raceScore } from './nitro-cycle.mjs';
import { EXIT_DRIVE_MODE, emptyExitWeights, exitAction, exitSeeds, mutateExit, validateExitWeights } from './exit-control.mjs';
import { alterApproach, driveState, drivingFeatures, mutateWeights, pulseManeuver, pulseSeeds,
  teachFromSamples, validateFreeDrive, zeroWeights } from './free-drive.mjs';

const { task, checkpointFile } = workerData;
const config = task.config, dir = taskDir(task.id);
const source = readJson(checkpointFile);
const latest = readJson(path.join(dir,'latest.json'),null);
const progress = latest?.progress ?? task;
const random = new Random(latest?.freeDrive?.randomState ?? config.seed);
const nominal = { name:'同起点', offset:source.freeDrive?.offset ?? source.progress?.benchmarkOffset ?? .35 };
const training = [{name:'训练 · 低速一瓶',offset:-.1,speedScale:.94,stock:1},
  {name:'训练 · 高速零瓶',offset:.18,speedScale:1.06,stock:0}];
const heldOut = [nominal,
  {name:'低速零瓶',offset:.35,speedScale:.88,stock:0},
  {name:'原速一瓶',offset:.35,speedScale:1,stock:1},
  {name:'高速两瓶',offset:.35,speedScale:1.12,stock:2}];
let steps=progress.steps||0, iteration=progress.iteration||0, episodes=progress.episodes||0;
let bestMs=progress.bestMs??null, bestScore=progress.bestScore??null, history=progress.history||[], evaluation=progress.evaluation??null;
let command, driver, weights, incumbentScore, baseline=progress.baseline;
const exitTraining=config.trainingMode===EXIT_DRIVE_MODE;
const objectiveVersion=exitTraining?4:3;
let exitWeights=source.freeDrive?.exitWeights??(exitTraining?emptyExitWeights():null);
const defaultCadence={hold:3,recovery:16};
let cadence=source.freeDrive?.cadence??defaultCadence;
let seedsTried=latest?.freeDrive?.objectiveVersion===objectiveVersion && latest.freeDrive.seedsTried;
const began=Date.now();
parentPort.on('message',msg=>{ if(msg.type==='pause'||msg.type==='stop') command=msg.type; });
const stats=()=>({steps,iteration,episodes,bestMs,bestScore,evaluation,history,baseline,
  trainedMs:(progress.trainedMs||0)+(task.pendingEvaluation?0:Date.now()-began)});
const emit=(status,message)=>parentPort.postMessage({type:'progress',patch:{...stats(),status,message,signature:driver.env.signature}});

async function race(scenario, candidate, capture=false, demonstrations=null, timing=cadence, recovery=exitWeights) {
  const env=driver.env, run=driver.reset(scenario.offset,capture), originalApply=driver.apply;
  let intervention=null, gate=0, lastDrift=-Infinity;
  const pulse={remaining:0,recovery:0,direction:0};
  if(demonstrations) driver.apply=(r,action,frames)=>{
    const base=driver.original(r), state=driveState(env.vehicle);
    demonstrations.push({features:drivingFeatures(r.observation,base,state),base,action,canBoost:state.canBoost});
    return originalApply.call(driver,r,action,frames);
  };
  try {
    while(!env.done&&!command) {
      if(!intervention) {
        intervention=alterApproach(env,run.observation,scenario);
        if(intervention) run.observation=env.observe();
      }
      if(candidate) {
        const base=driver.original(run);
        const state=driveState(env.vehicle);
        state.held=env.previousInput.rawDriftHeld;
        if(state.held) {state.heldDriftSteer=env.previousInput.steer;lastDrift=env.elapsed;}
        state.recentDrift=env.elapsed-lastDrift<1400;
        const proposed=pulseManeuver(base,run.observation,state,candidate,timing,pulse);
        const action=recovery ? exitAction(proposed,run.observation,state,recovery) : proposed;
        if((proposed===3||proposed===4)&&action!==proposed) pulse.remaining=0;
        driver.apply(run,action);
      } else {
        const at=env.courseProgress(), next=driver.gates[gate];
        if(next&&at>=next.start&&at<next.end) driver.segment(run,next,driver.choose(run.observation,gate++));
        else { if(next&&at>=next.end) gate++; driver.apply(run,driver.original(run)); }
      }
      if(env.steps%64===0) await yieldLoop();
    }
    const replay=driver.replay(run);
    return {result:{...replay.result,...replay.techniques,highSpeedCharge:run.charge,scenario:scenario.name,intervention},replay};
  } finally {
    if(demonstrations) driver.apply=originalApply;
  }
}

function score(results) {
  return results.reduce((sum, result)=>sum+(result.completed
    ? raceScore(result)-.45*result.collisions+2*Math.min(5,result.measuredDriftSprays)
    : -350+100*result.progress),0)/results.length;
}

async function save(kind, candidate) {
  atomicJson(path.join(dir,kind+'.json'),{...source,taskId:task.id,config,progress:stats(),
    freeDrive:{weights:candidate,randomState:random.state,offset:nominal.offset,incumbentScore,seedsTried,objectiveVersion,cadence,...(exitWeights?{exitWeights}:{})}});
}

async function evaluate(candidate) {
  emit('evaluating','正在复测原始发车及三组变速、变库存的两圈');
  const runs=[];
  for(const scenario of heldOut) {
    runs.push(await race(scenario,candidate,scenario===nominal));
    if(command) return;
  }
  const results=runs.map(run=>run.result), comparable=results[0];
  if(results.some((result,index)=>index>0&&!result.intervention))
    throw new Error('复测未能施加入弯速度和库存变化');
  evaluation={...summarizeEvaluation(results),atSteps:steps,episodes:results,baseline,comparable};
  const replay={...runs[0].replay,controls:{...runs[0].replay.controls,source:'free-drive'},
    run:{phase:task.pendingEvaluation?'model-run':'evaluation',checkpoint:'latest',trainingSteps:steps,iteration,recordedAt:new Date().toISOString()}};
  atomicJson(path.join(dir,'latest-replay.json'),replay);
  const candidateScore=exitTraining?exitScore(comparable):score(results);
  if(!task.pendingEvaluation&&comparable.completed&&comparable.measuredDriftSprays>0&&
      (bestScore===null||candidateScore>bestScore)) {
    bestScore=candidateScore; bestMs=comparable.timeMs;
    atomicJson(path.join(dir,'best-replay.json'),{...replay,run:{...replay.run,checkpoint:'best'}});
    await save('best',candidate);
  }
}

async function trial(candidate, timing=cadence) {
  const results=[];
  for(const scenario of [nominal,...training]) {
    const {result}=await race(scenario,candidate,false,null,timing);
    if(command) return -Infinity;
    steps+=result.steps; episodes++; results.push(result);
  }
  const value=score(results);
  const valid=results[0].completed && results[0].measuredDriftSprays>0;
  const rank=valid ? value : value-500;
  appendFileSync(path.join(dir,'drift-trials.jsonl'),JSON.stringify({
    atSteps:steps,timing,score:value,selected:rank>(incumbentScore??-Infinity),
    results:results.map(({scenario,timeMs,completed,collisions,driftAttempts,chargedDrifts,measuredDriftCharge,
      measuredDriftSprays,nitro,nitroCoverage,longestNitroGapMs})=>({scenario,timeMs,completed,collisions,
      driftAttempts,chargedDrifts,measuredDriftCharge,measuredDriftSprays,nitro,nitroCoverage,longestNitroGapMs})),
  })+'\n');
  return rank;
}

function exitScore(result) {
  if(!result.completed || !result.measuredDriftSprays) return -500+result.progress;
  return -result.timeMs/1000-.7*result.collisions
    -55*Math.max(0,.297-result.nitroCoverage)+4*result.nitroCoverage-.04*result.longestNitroGapMs/1000;
}

async function exitTrial(candidate, timing, recovery, sourceKind) {
  const {result}=await race(nominal,candidate,false,null,timing,recovery);
  if(command) return;
  steps+=result.steps; episodes++;
  const rank=exitScore(result);
  const selected=rank>(incumbentScore??-Infinity);
  appendFileSync(path.join(dir,'exit-trials.jsonl'), JSON.stringify({steps,sourceKind,timing,rank,selected,result})+'\n');
  if(selected) {
    incumbentScore=rank; weights=candidate; cadence=timing; exitWeights=recovery;
  }
}

async function trainExit() {
  if(incumbentScore===null) {
    await exitTrial(weights,cadence,exitWeights,'起始模型');
    await evaluate(weights);
    if(!command) await save('latest',weights);
  }
  if(!seedsTried) {
    for(const recovery of exitSeeds()) {
      if(command||steps>=config.totalSteps) break;
      await exitTrial(weights,cadence,recovery,'分开探索松漂、回正、延后喷氮');
      emit('running','正在分别试验松漂、回正和延后喷氮');
    }
    if(!command) seedsTried=true;
  }
  while(!command&&steps<config.totalSteps) {
    const scale=[.32,.12,.04,.22][iteration%4];
    const recovery=iteration%4!==3?mutateExit(exitWeights,random,scale):exitWeights;
    const candidate=iteration%4===3?mutateWeights(weights,random,scale):weights;
    const timing=iteration%7===0&&random.next()<.5 ? {hold:Math.max(1,Math.min(9,cadence.hold+(random.next()<.5?-1:1))),
      recovery:Math.max(4,Math.min(38,cadence.recovery+(random.next()<.5?-2:2)))} : cadence;
    await exitTrial(candidate,timing,recovery,'按碰撞、速度和氮气覆盖优化');
    iteration++;
    emit('running',`出弯控制探索 · ${episodes} 局`);
    if(!command&&iteration%12===0) {
      await evaluate(weights);
      history.push({iteration,steps,loss:0,reward:incumbentScore,bestMs,medianMs:evaluation?.medianMs});
      if(history.length>1000)history=history.slice(-1000);
      await save('latest',weights);
    }
  }
  if(!command) await evaluate(weights);
  if(Number.isFinite(incumbentScore)) await save('latest',weights);
}

try {
  // The source selector runs only as a teacher and comparison. The new policy runs at every control step.
  driver=await TechniqueDriver.create({...config,trainingMode:NITRO_MODE},source);
  assertCompatible(source,driver.env.signature);
  const demonstrations=[];
  if(!baseline) {
    const measured=[];
    for(const scenario of heldOut) {
      const item=await race(scenario,null,false,scenario===nominal?demonstrations:null);
      if(command) break;
      if(scenario!==nominal&&!item.result.intervention) throw new Error('对照未能施加入弯速度和库存变化');
      measured.push(item.result);
    }
    if(measured.length===heldOut.length) baseline=measured;
  }
  if(source.freeDrive) validateFreeDrive(source.freeDrive.weights,source.freeDrive.cadence);
  weights=source.freeDrive?.weights ?? zeroWeights();
  incumbentScore=source.freeDrive?.objectiveVersion===objectiveVersion ? source.freeDrive.incumbentScore : null;
  if(!task.pendingEvaluation && incumbentScore===null) bestScore=null;
  if(exitWeights) validateExitWeights(exitWeights);
  if(task.pendingEvaluation) await evaluate(weights);
  else if(exitTraining&&!command) await trainExit();
  else if(!command) {
    if(incumbentScore===null) {
      incumbentScore=await trial(weights);
      if(demonstrations.length&&!command) {
        const learned=teachFromSamples(demonstrations);
        for(const bias of [0, .5, -.5]) {
          const candidate=learned.map(row=>[row[0]+bias,...row.slice(1)]);
          const value=await trial(candidate);
          if(value>incumbentScore) {weights=candidate;incumbentScore=value;}
        }
      }
      await evaluate(weights);
      await save('latest',weights);
    }
    if(!seedsTried && steps<config.totalSteps && !command) {
      for(const candidate of pulseSeeds(weights)) {
        const value=await trial(candidate.weights,candidate.cadence);
        if(command) break;
        if(value>incumbentScore) {weights=candidate.weights;cadence=candidate.cadence;incumbentScore=value;}
        emit('running','正在比较不同车速、弯度和回正时机下的漂移策略');
      }
      if(!command) {
        seedsTried=true;
        await evaluate(weights);
        await save('latest',weights);
      }
    }
    while(steps<config.totalSteps&&!command) {
      const candidate=mutateWeights(weights,random,[1.2,.6,.3,.12][iteration%4]);
      const timing=iteration%5===0 ? {hold:Math.max(1,Math.min(9,cadence.hold+(random.next()<.5?-1:1))),
        recovery:Math.max(4,Math.min(38,cadence.recovery+(random.next()<.5?-2:2)))} : cadence;
      const value=await trial(candidate,timing);
      if(command) break;
      if(value>incumbentScore) {weights=candidate;cadence=timing;incumbentScore=value;}
      iteration++;
      emit('running',`整圈自主探索 · 已完成 ${episodes} 局训练试跑`);
      if(iteration%8===0||steps>=config.totalSteps) {
        await evaluate(weights);
        history.push({iteration,steps,loss:0,reward:incumbentScore,bestMs,medianMs:evaluation?.medianMs});
        if(history.length>1000)history=history.slice(-1000);
        await save('latest',weights);
      }
    }
    if(!command||Number.isFinite(incumbentScore)) await save('latest',weights);
  }
  const status=command==='stop'?'stopped':command?'paused':task.pendingEvaluation?.returnStatus??'completed';
  parentPort.postMessage({type:'done',patch:{...stats(),status,message:command?'整圈策略检查点已保存':'整圈自主训练与两圈复测完成'}});
} catch(error) {
  parentPort.postMessage({type:'error',message:error.message});
} finally {
  driver?.dispose(); parentPort.close();
}
