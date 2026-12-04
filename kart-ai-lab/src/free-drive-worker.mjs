import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { atomicJson, readJson, taskDir } from './storage.mjs';
import { assertCompatible, Random, summarizeEvaluation } from './policy.mjs';
import { TechniqueDriver } from './techniques.mjs';
import { NITRO_MODE, raceScore } from './nitro-cycle.mjs';
import { BRANCH_EXIT_MODE, branchAction, branchFeatures, compareBranches, validateBranchPolicy } from './branch-exit.mjs';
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
const branchTraining=config.trainingMode===BRANCH_EXIT_MODE;
const exitTraining=config.trainingMode===EXIT_DRIVE_MODE||branchTraining;
const objectiveVersion=branchTraining?5:exitTraining?4:3;
let branchPolicy=source.freeDrive?.branchPolicy??[];
let branchTrials=progress.branchTrials??0;
let branchRounds=progress.branchRounds??0;
if(branchTraining && task.parentId) {
  const parent=source.taskId===task.id
    ? readJson(path.join(taskDir(task.parentId),task.parentCheckpoint==='best'?'best.json':'latest.json'),null)
    : source;
  const parentRuns=parent?.progress?.evaluation?.episodes;
  if(parentRuns?.length===heldOut.length) baseline=parentRuns;
}
let exitWeights=source.freeDrive?.exitWeights??(exitTraining?emptyExitWeights():null);
const defaultCadence={hold:3,recovery:16};
let cadence=source.freeDrive?.cadence??defaultCadence;
let seedsTried=latest?.freeDrive?.objectiveVersion===objectiveVersion && latest.freeDrive.seedsTried;
const began=Date.now();
parentPort.on('message',msg=>{ if(msg.type==='pause'||msg.type==='stop') command=msg.type; });
const stats=()=>({steps,iteration,episodes,bestMs,bestScore,evaluation,history,baseline,branchTrials,branchRounds,
  trainedMs:(progress.trainedMs||0)+(task.pendingEvaluation?0:Date.now()-began)});
const emit=(status,message)=>parentPort.postMessage({type:'progress',patch:{...stats(),status,message,signature:driver.env.signature}});

function controllerStep(run, stateMemory, candidate, timing, recovery, branches, forced) {
  const env=driver.env;
  const base=driver.original(run), state=driveState(env.vehicle), pulse=stateMemory.pulse;
  state.held=env.previousInput.rawDriftHeld;
  if(state.held) {state.heldDriftSteer=env.previousInput.steer;stateMemory.lastDrift=env.elapsed;}
  state.recentDrift=env.elapsed-stateMemory.lastDrift<1400;
  const proposed=pulseManeuver(base,run.observation,state,candidate,timing,pulse);
  let action=recovery?exitAction(proposed,run.observation,state,recovery):proposed;
  if(forced) {
    stateMemory.override=forced;
    stateMemory.cooldown=9;
  } else if(!stateMemory.override && stateMemory.cooldown===0) {
    const chosen=branchAction(run.observation,state,branches);
    if(chosen) {
      stateMemory.override={action:chosen.action, remaining:chosen.hold};
      stateMemory.cooldown=9;
    }
  }
  if(stateMemory.override) {
    action=stateMemory.override.action;
    if(--stateMemory.override.remaining===0) stateMemory.override=null;
  } else if(stateMemory.cooldown>0) stateMemory.cooldown--;
  if((proposed===3||proposed===4)&&action!==proposed) pulse.remaining=0;
  driver.apply(run,action);
  return action;
}

function newControllerState() {
  return {pulse:{remaining:0,recovery:0,direction:0},lastDrift:-Infinity,override:null,cooldown:0};
}

async function race(scenario, candidate, capture=false, demonstrations=null, timing=cadence, recovery=exitWeights, branches=branchPolicy, trace=null) {
  const env=driver.env, run=driver.reset(scenario.offset,capture), originalApply=driver.apply;
  let intervention=null, gate=0;
  const memory=newControllerState();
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
        const sample=trace ? {observation:run.observation, memory:structuredClone(memory),
          collisions:env.vehicle.runtime.resultCrashCount} : null;
        const action=controllerStep(run,memory,candidate,timing,recovery,branches);
        if(sample) trace.push({...sample, action});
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
    freeDrive:{weights:candidate,randomState:random.state,offset:nominal.offset,incumbentScore,seedsTried,objectiveVersion,cadence,...(exitWeights?{exitWeights}:{}),...(branchTraining?{branchPolicy}:{})}});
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
  const candidateScore=branchTraining?branchRaceScore(comparable):exitTraining?exitScore(comparable):score(results);
  if(!task.pendingEvaluation&&comparable.completed&&comparable.measuredDriftSprays>0&&
      (!branchTraining||comparable.nitroCoverage>=.30)&&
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

function branchRaceScore(result) {
  if(!result.completed || !result.measuredDriftSprays || result.nitroCoverage<.30) return -Infinity;
  return -result.timeMs/1000-.48*result.collisions-.035*result.longestNitroGapMs/1000;
}

async function sampleBranch(scenario, trace, frame, override) {
  const env=driver.env, run=driver.reset(scenario.offset,false), vehicle=env.vehicle;
  const observe=env.observe;
  // Replaying an observed input prefix needs physics, but no recomputed network inputs.
  env.observe=()=>run.observation;
  try {
    for(let i=0;i<frame;i++) driver.apply(run,trace[i].action);
  } finally { env.observe=observe; }
  run.observation=env.observe();
  const observed=trace[frame];
  if(observed.observation.some((value,index)=>Math.abs(value-run.observation[index])>1e-7) ||
      vehicle.runtime.resultCrashCount!==observed.collisions)
    throw new Error('无法确定性地恢复分支起点');
  const memory=structuredClone(observed.memory);
  const state=driveState(vehicle);
  state.held=env.previousInput.rawDriftHeld;
  const features=branchFeatures(run.observation,state);
  const start=env.courseProgress(), crashes=vehicle.runtime.resultCrashCount;
  const end=env.steps+34;
  let first=true;
  while(!env.done&&env.steps<end&&!command) {
    controllerStep(run,memory,weights,cadence,exitWeights,branchPolicy,
      first&&override?{action:override.action,remaining:override.hold}:null);
    first=false;
  }
  steps+=env.steps-frame;
  branchTrials++;
  return {features,collisions:vehicle.runtime.resultCrashCount-crashes,distance:env.courseProgress()-start,
    speed:vehicle.displaySpeedKmh()};
}

async function branchExamples(scenario) {
  const trace=[];
  await race(scenario,weights,false,null,cadence,exitWeights,branchPolicy,trace);
  const examples=[];
  for(let hit=1;hit<trace.length&&!command;hit++) {
    if(trace[hit].collisions<=trace[hit-1].collisions) continue;
    const options=[];
    for(const advance of [5,8,10,13,16,21]) {
      if(hit<advance||steps>=config.totalSteps||command) break;
      const frame=hit-advance;
      const original=await sampleBranch(scenario,trace,frame);
      if(!original.collisions) continue;
      for(const action of [0,1,2,3,4,8,9,10]) {
        if(action===trace[frame].action) continue;
        for(const hold of [2,3,5]) {
          const candidate=await sampleBranch(scenario,trace,frame,{action,hold});
          const gain=compareBranches(original,candidate);
          if(Number.isFinite(gain))
            options.push({features:candidate.features,action,hold,gain,advance});
          if(command) break;
          await yieldLoop();
        }
      }
    }
    options.sort((a,b)=>b.gain-a.gain);
    examples.push(options.slice(0,5));
    emit('running',`从相同出弯状态已对照 ${branchTrials} 次`);
  }
  return examples;
}

async function branchTrackTrial(samples) {
  const {result}=await race(nominal,weights,false,null,cadence,exitWeights,samples);
  if(command) return -Infinity;
  episodes++;
  const value=branchRaceScore(result);
  appendFileSync(path.join(dir,'branch-validations.jsonl'),JSON.stringify({branchTrials,examples:samples.length,result})+'\n');
  return value;
}

async function trainBranches() {
  const current=await branchTrackTrial(branchPolicy);
  incumbentScore=current;
  if(!command) await evaluate(weights);
  for(;branchRounds<3&&steps<config.totalSteps&&!command;branchRounds++) {
    const scenario=branchRounds===1 ? {name:'不同发车偏移',offset:.10} : nominal;
    const examples=await branchExamples(scenario);
    for(const alternatives of examples) {
      let winner=null,rating=incumbentScore;
      for(const {features,action,hold} of alternatives) {
        for(const radius of [.018,.065,.14]) {
          if(command) break;
          const prototype={features,action,hold,radius};
          const trial=[...branchPolicy,prototype];
          const value=await branchTrackTrial(trial);
          if(value>rating+1e-6){winner=prototype;rating=value;}
        }
      }
      if(winner) {branchPolicy=[...branchPolicy,winner];incumbentScore=rating;}
      if(command) break;
      emit('running',`使用 ${branchTrials} 次局部分支结果检验整圈策略`);
    }
    if(!command) {
      iteration++;
      await evaluate(weights);
      history.push({iteration,steps,loss:0,reward:incumbentScore,bestMs,medianMs:evaluation?.medianMs});
      await save('latest',weights);
    }
  }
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
  if(branchTraining) validateBranchPolicy(branchPolicy);
  if(task.pendingEvaluation) await evaluate(weights);
  else if(branchTraining&&!command) await trainBranches();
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
