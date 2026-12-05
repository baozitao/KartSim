import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { createRecordedEnvironment } from './recording.mjs';
import { FreshPolicy } from './fresh-policy.mjs';
import { assertCompatible, summarizeEvaluation } from './policy.mjs';
import { atomicJson, readJson, taskDir } from './storage.mjs';
import { delayedCredit, driftFeatures, matchedScenarios } from './matched-drift.mjs';

const {task,checkpointFile}=workerData, config=task.config, dir=taskDir(task.id);
const checkpoint=readJson(checkpointFile);
const progress=task.pendingEvaluation?task:checkpoint.taskId===task.id?checkpoint.progress:task;
let steps=progress.steps??0, comparisons=progress.comparisons??0, credits=progress.credits??0;
let episodes=progress.episodes??0, iteration=progress.iteration??0, bestMs=progress.bestMs??null;
let evaluation=progress.evaluation??null, baseline=progress.baseline??null, command, policy, env;
let history=progress.history??[];
const before=Date.now(), offset=0;
const trainingScenarios=matchedScenarios(config.seed);
const verificationOffsets=[0,-.4,.4];
parentPort.on('message',({type})=>{if(type==='pause'||type==='stop')command=type;});
const stats=()=>({steps,comparisons,credits,episodes,iteration,bestMs,evaluation,baseline,history,
  trainingScenarios,trainedMs:(progress.trainedMs??0)+(task.pendingEvaluation?0:Date.now()-before)});
const emit=(status,message)=>parentPort.postMessage({type:'progress',patch:{...stats(),status,message,signature:env.signature}});

const rank=result=>result.completed
  ? -result.timeMs/1000-.55*result.collisions+27*result.nitroCoverage+.7*result.driftBottlesUsed+8*(result.driftNitroChain??0)
  : -500+result.progress;
function changeApproachSpeed(scale) {
  const velocity=env.vehicle.body.linearVelocity;
  velocity.x*=scale;
  velocity.z*=scale;
}

async function race(start,capture=false,trace=null,scenario=null) {
  let obs=env.reset(start), adjusted=false;
  while(!env.done&&!command) {
    let speedScale=1;
    if(scenario&&!adjusted&&scenario.speedScale!==1&&obs[0]>.45&&
        Math.abs(obs[12]-obs[8])>.10&&env.courseProgress()>=scenario.changeAfter) {
      speedScale=scenario.speedScale;
      changeApproachSpeed(speedScale);
      obs=env.observe();
      adjusted=true;
    }
    const action=policy.predict(obs,true).action;
    if(trace) trace.push({obs,action,timeMs:env.elapsed,speedScale});
    obs=env.step(action).observation;
    if(env.steps%64===0) await yieldLoop();
  }
  return {result:env.result(),replay:capture?env.replay():null};
}

function candidateFrames(trace,scenario) {
  const chosen=[];
  let last=-10000;
  for(let i=1+scenario.stagger;i<trace.length;i+=2+scenario.stagger) {
    const {obs,timeMs}=trace[i];
    const bend=Math.abs(Math.atan2(obs[12],obs[13])-Math.atan2(obs[8],obs[9]));
    if(timeMs-last<2200||timeMs<2500||obs[0]<.42||bend<scenario.bendThreshold||obs[30]||obs[31]) continue;
    last=timeMs; chosen.push(i);
  }
  if(chosen.length<=30) return chosen;
  return chosen.filter((_,index)=>Math.floor(index*30/chosen.length)!==Math.floor((index-1)*30/chosen.length));
}

async function alternative(start,trace,index,first) {
  let obs=env.reset(start);
  const observe=env.observe;
  env.observe=()=>obs;
  try {
    for(let i=0;i<index;i++) {
      if(trace[i].speedScale!==1) changeApproachSpeed(trace[i].speedScale);
      env.step(trace[i].action);
    }
    if(trace[index].speedScale!==1) changeApproachSpeed(trace[index].speedScale);
  }
  finally {env.observe=observe;}
  obs=env.observe();
  const source=trace[index];
  if(source.timeMs!==env.elapsed||source.obs.some((value,i)=>Math.abs(value-obs[i])>1e-7))
    throw new Error('普通转向和漂移的试跑起点不一致');
  const reference=env.result(), position=env.courseProgress(), limit=env.elapsed+12288;
  const provenance=env.nitroProvenance, startingUses=provenance.used;
  let chain=0;
  obs=env.step(first).observation; steps++;
  while(!env.done&&!command&&env.elapsed<limit) {
    obs=env.step(policy.predict(obs,true).action).observation;
    chain=Math.max(chain,Math.min(provenance.chain,provenance.used-startingUses));
    steps++;
    if(steps%64===0) await yieldLoop();
  }
  const result=env.result();
  return {distance:env.courseProgress()-position,collisions:result.collisions-reference.collisions,
    driftBottlesUsed:result.driftBottlesUsed-reference.driftBottlesUsed,chain,failed:env.done&&!result.completed};
}

async function examples(scenario) {
  const start=scenario.offset, trace=[];
  await race(start,false,trace,scenario);
  const matches=[];
  for(const index of candidateFrames(trace,scenario)) {
    if(command||steps>=config.totalSteps) break;
    let grip=null;
    for(const action of [0,1,2]) {
      const next=await alternative(start,trace,index,action);
      if(!grip || (grip.failed&&!next.failed) ||
          (next.failed===grip.failed&&next.distance-12*next.collisions>grip.distance-12*grip.collisions))
        grip=next;
    }
    let winner=null, winningTrial;
    for(const action of [3,4,18,19,20,21]) {
      if(command) break;
      const drift=await alternative(start,trace,index,action);
      comparisons++;
      const credit=delayedCredit(grip,drift);
      if(credit>0) {
        credits++;
        if(!winner||credit>winner.credit) {
          winner={features:driftFeatures(trace[index].obs),action,hold:1,credit};
          winningTrial=drift;
        }
      }
    }
    appendFileSync(path.join(dir,'matched-drift-trials.jsonl'),JSON.stringify({
      offset:start,scenario,atMs:trace[index].timeMs,grip,drift:winningTrial,action:winner?.action,credit:winner?.credit??0})+'\n');
    if(winner) matches.push(winner);
    emit('running',`同状态对照 ${comparisons} 次 · 确实喷氮并追回时间 ${credits} 次`);
  }
  return matches.sort((a,b)=>b.credit-a.credit);
}

async function save(kind) {
  atomicJson(path.join(dir,kind+'.json'),{...checkpoint,taskId:task.id,config,signature:env.signature,
    progress:stats(),policy:await policy.serialize()});
}

async function evaluate(promote) {
  emit('evaluating','正在用实际发车条件复测两圈');
  const runs=[];
  for(const start of verificationOffsets) {
    runs.push(await race(start,start===offset));
    if(command) return;
  }
  const results=runs.map((item,index)=>({...item.result,scenario:index===0?'同起点':`发车偏移 ${verificationOffsets[index]} 米`}));
  const comparable=results[0];
  if(!baseline) baseline=results;
  else baseline=baseline.map((previous,index)=>({...previous,scenario:results[index]?.scenario}));
  evaluation={...summarizeEvaluation(results),atSteps:steps,episodes:results,baseline,comparable};
  const replay={...runs[0].replay,run:{phase:task.pendingEvaluation?'model-run':'evaluation',checkpoint:'latest',
    trainingSteps:steps,iteration,recordedAt:new Date().toISOString()}};
  atomicJson(path.join(dir,'latest-replay.json'),replay);
  if(promote&&comparable.completed) {
    bestMs=comparable.timeMs;
    atomicJson(path.join(dir,'best-replay.json'),{...replay,run:{...replay.run,checkpoint:'best'}});
    await save('best');
  }
}

try {
  env=await createRecordedEnvironment(config);
  assertCompatible(checkpoint,env.signature);
  policy=new FreshPolicy(config,checkpoint.policy);
  await policy.restoreOptimizer(checkpoint.policy);
  if(task.pendingEvaluation) await evaluate(false);
  else {
    await evaluate(!bestMs);
    let bestScore=rank(evaluation?.comparable??{completed:false,progress:0});
    for(;iteration<trainingScenarios.length&&steps<config.totalSteps&&!command;) {
      const candidates=await examples(trainingScenarios[iteration]);
      for(const {features,action,hold} of candidates.slice(0,16)) {
        const original=policy.matchedDrift;
        if(original.length>=96||command) break;
        let winning=null;
        for(const radius of [.025,.08,.16]) {
          policy.matchedDrift=[...original,{features,action,hold,radius}];
          const {result}=await race(offset); episodes++;
          const score=rank(result);
          if(!command&&score>bestScore+1e-6&&result.driftBottlesUsed>=(baseline?.[0]?.driftBottlesUsed??0)&&
            result.driftNitroChain>=(baseline?.[0]?.driftNitroChain??0)) {
            winning=policy.matchedDrift; bestScore=score;
          }
        }
        policy.matchedDrift=winning??original;
        emit('running',`局部学出的动作正在两圈复核 · 保留 ${policy.matchedDrift.length} 条`);
      }
      if(command) break;
      iteration++;
      await evaluate(true);
      history.push({iteration,steps,loss:0,reward:bestScore,bestMs,medianMs:evaluation?.medianMs});
      await save('latest');
    }
    await save('latest');
  }
  const status=command==='pause'?'paused':command?'stopped':task.pendingEvaluation?.returnStatus??'completed';
  parentPort.postMessage({type:'done',patch:{...stats(),status,message:command?'当前匹配策略检查点已保存':'同状态延迟收益训练与两圈复测完成'}});
} catch(error) { parentPort.postMessage({type:'error',message:error.message}); }
finally { policy?.dispose(); parentPort.close(); }
