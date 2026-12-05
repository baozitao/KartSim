import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { ACTION_VERSION } from './config.mjs';
import { createRecordedEnvironment } from './recording.mjs';
import { Policy, Random, assertCompatible, summarizeEvaluation } from './policy.mjs';
import { atomicJson, readJson, taskDir } from './storage.mjs';
import { defaultStateRace, validateStateRace, perturbStateRace, wantsInstant, STATE_PREVIEW_MODE, defaultPreview, validatePreview, archiveRace } from './state-race-policy.mjs';

import { compileDrivingPolicy, createRacePreview } from './state-race-preview.mjs';
import { createAdaptiveRacePreview } from './adaptive-race-preview.mjs';
import { createBranchRacePreview } from './branch-race-preview.mjs';
import { canUpgradeStockSetup, STOCK_KEYS_ACTION, usesStockKeys } from './technique-environment.mjs';

const {task,checkpointFile}=workerData, config=task.config, dir=taskDir(task.id);
const source=readJson(checkpointFile);
const progress=!task.pendingEvaluation&&source.taskId===task.id ? source.progress : task;
const rng=new Random((source.taskId===task.id?progress.randomState:undefined)??config.seed);
const stateRace=validateStateRace(source.stateRace??defaultStateRace);
const preview=config.trainingMode===STATE_PREVIEW_MODE;
let champion={policy:{format:source.policy.format,weights:source.policy.weights},stateRace,
  ...(preview?{preview:validatePreview(source.preview??defaultPreview)}:{})};
let planner, adaptivePlanner;
let steps=progress.steps??0, iteration=progress.iteration??0, episodes=progress.episodes??0, env;
let bestMs=progress.bestMs??null, baseline=progress.baseline??null, evaluation=progress.evaluation??null;
let history=progress.history??[], command;
const started=Date.now(), pending=task.pendingEvaluation;
const strategyRevision=1;
const archiveFile=path.join(dir,'strategy-archive.json');
const savedArchive=readJson(archiveFile,null);
const archive=new Map();
if(savedArchive?.revision===strategyRevision) {
  for(const [,entry] of savedArchive.entries) archiveRace(archive,entry.policy,entry.result);
}
function keepAlternative(candidate,result) {
  if(archiveRace(archive,candidate,result))
    atomicJson(archiveFile,{revision:strategyRevision,entries:[...archive]});
}
parentPort.on('message',({type})=>{if(type==='pause'||type==='stop') command=type;});
const stats=()=>({steps,iteration,episodes,bestMs,baseline,evaluation,history,archiveSize:archive.size,randomState:rng.state,
  trainedMs:(progress.trainedMs??0)+(pending?0:Date.now()-started)});
const emit=(status,message,live)=>parentPort.postMessage({type:'progress',patch:{...stats(),status,message,signature:env.signature},live});
function save(kind) {
  atomicJson(path.join(dir,kind+'.json'),{format:'kart-ai-checkpoint-v1',taskId:task.id,
    signature:env.signature,config,progress:stats(),...champion});
}
async function run(candidate,{offset=0,cap=Infinity,capture=false,evaluating=false}={}) {
  const policy=planner?null:new Policy(config,candidate.policy);
  const predict=planner?compileDrivingPolicy(candidate.policy,config.guidance):observation=>policy.predict(observation,true).action;
  const state={nextPreview:0};
  let obs=env.reset(offset), instantUses=0, miniUses=0, highSpeedMs=0, nextUpdate=12000;
  try {
    while(!env.done&&!command&&env.elapsed<cap) {
      const action=predict(obs);
      const style=adaptivePlanner
        ? await adaptivePlanner(env,obs,predict,candidate.stateRace,candidate.preview,state,()=>Boolean(command))
        : candidate.preview;
      if(command) break;
      const [selected,frames,miniTap]=planner?planner(env,obs,action,predict,candidate.stateRace,style,state):[action,4];
      const instant=wantsInstant(candidate.stateRace,obs,env.vehicle);
      const before=env.elapsed;
      obs=env.step(selected,instant,frames,candidate.preview?.startBooster).observation;
      if(env.vehicle.displaySpeedKmh()>=260) highSpeedMs+=env.elapsed-before;
      if(instant&&env.vehicle.runtime.instantAccelerationActive) instantUses++;
      if(miniTap&&env.vehicle.runtime.physicsState===2) miniUses++;
      if(!capture) { env.discardRecording(); }
      if(planner&&env.elapsed>=nextUpdate) {
        nextUpdate+=12000;
        emit(evaluating?'evaluating':'running',`物理预演已推进至 ${Math.floor(env.result().progress*100)}%`);
        await yieldLoop();
      } else if(env.steps%128===0) await yieldLoop();
    }
    const result={...env.result(),instantUses,miniUses,highSpeedMs,offset};
    return {result,replay:capture?{...env.replay(),result,run:{phase:pending?'model-run':'evaluation',
      checkpoint:pending?.checkpoint??'latest',trainingSteps:pending?source.progress.steps:steps,
      iteration:pending?source.progress.iteration:iteration,strategyRevision,recordedAt:new Date().toISOString()}}:null};
  } finally { policy?.dispose(); }
}
async function verify(offsets=[-.4,.4]) {
  emit('evaluating',offsets.length?'正在复测固定发车点和两个偏移起点':'正在复测固定发车点');
  const centre=await run(champion,{capture:true,evaluating:true});
  if(command) return;
  const results=[{...centre.result,scenario:'标准发车'}];
  for(const offset of offsets) {
    const {result}=await run(champion,{offset,evaluating:true});
    if(command) return;
    results.push({...result,scenario:`发车偏移 ${offset} 米`});
  }
  if(!baseline) baseline=results;
  if(!pending||!evaluation) evaluation={...summarizeEvaluation(results),atSteps:steps,episodes:results,baseline,comparable:results[0]};
  atomicJson(path.join(dir,'latest-replay.json'),centre.replay);
  if(!pending&&centre.result.completed&&centre.result.timeMs===bestMs)
    atomicJson(path.join(dir,'best-replay.json'),{...centre.replay,run:{...centre.replay.run,checkpoint:'best'}});
  return centre.replay;
}
function reuseConfirmedBaseline() {
  if(task.parentCheckpoint!=='best'||source.taskId!==task.parentId||
      source.config.trainingMode!==config.trainingMode||source.config.guidance!==config.guidance) return null;
  const replay=readJson(path.join(taskDir(task.parentId),'best-replay.json'),null);
  if(!replay?.result?.completed||replay.run?.strategyRevision!==strategyRevision||
      replay.controls?.startOffset!==0||replay.result.timeMs!==source.progress.bestMs||
      replay.result.timeMs>config.maxEpisodeSeconds*1000) return null;
  if(Object.keys(env.signature).some(key=>JSON.stringify(replay.signature?.[key])!==JSON.stringify(env.signature[key]))) return null;
  baseline=[{...replay.result,scenario:'标准发车'}];
  return {...replay,run:{...replay.run,sourceTask:task.parentId,trainingSteps:0,iteration:0}};
}

try {
  env=await createRecordedEnvironment(config);
  if(task.parentId===source.taskId&&canUpgradeStockSetup(source.config.vehicleSetup,config.vehicleSetup)) {
    const {vehicleSetup,...legacy}=env.signature;
    const previousSetup=source.config.vehicleSetup;
    const previousSignature=previousSetup?{...legacy,vehicleSetup:previousSetup}:
      {...legacy,dimensions:'standard-0.9x1.5x1'};
    assertCompatible(source,{...previousSignature,action:usesStockKeys(previousSetup)?STOCK_KEYS_ACTION:ACTION_VERSION});
  } else assertCompatible(source,env.signature);
  if(preview) {
    planner=await createRacePreview(config);
    if(champion.preview.branchSearch) adaptivePlanner=await createBranchRacePreview(config,planner);
    else if(champion.preview.adaptiveStyle) adaptivePlanner=await createAdaptiveRacePreview(config,planner);
  }
  if(pending) {
    const replay=await verify(preview?[]:undefined);
    parentPort.postMessage({type:'done',patch:{...stats(),pendingEvaluation:null,
      status:command==='pause'?'paused':command?'stopped':pending.returnStatus,message:command?'复测已中断':'复测已完成',
      ...(replay?{lastRun:{...replay.run,result:replay.result}}:{})}});
  } else {
    if(!baseline) {
      const initial=reuseConfirmedBaseline()??await verify(preview?[]:undefined);
      if(initial?.result.completed) {
        bestMs=initial.result.timeMs;
        keepAlternative(champion,initial.result);
        atomicJson(path.join(dir,'best-replay.json'),{...initial,run:{...initial.run,checkpoint:'best'}});
        save('best');
      }
      save('latest');
    }
    while(steps<config.totalSteps&&!command) {
      const alternatives=[...archive.values()].filter(entry=>entry.result.timeMs!==bestMs);
      const fromArchive=alternatives.length>0&&iteration%3===2;
      const parent=fromArchive?alternatives[Math.floor(rng.next()*alternatives.length)].policy:champion;
      const candidate=perturbStateRace(parent,rng,iteration);
      const {result,replay}=await run(candidate,{cap:bestMs===null?Infinity:bestMs+15000,capture:preview});
      if(command) break;
      steps+=result.steps;iteration++;episodes++;
      const improved=result.completed&&(bestMs===null||result.timeMs<bestMs);
      keepAlternative(candidate,result);
      if(improved) {
        const verified=replay?{result,replay}:await run(candidate,{capture:true});
        if(command) break;
        if(!verified.result.completed||verified.result.timeMs!==result.timeMs)
          throw new Error('候选策略的整场回放未能复现实测成绩');
        champion=candidate;bestMs=result.timeMs;
        atomicJson(path.join(dir,'best-replay.json'),{...verified.replay,run:{...verified.replay.run,checkpoint:'best'}});
        save('best');
      }
      appendFileSync(path.join(dir,'state-race-trials.jsonl'),JSON.stringify({iteration,steps,result,improved,fromArchive})+'\n');
      history.push({iteration,steps,evalBestMs:result.completed?result.timeMs:null,bestMs});
      if(history.length>1000) history=history.slice(-1000);
      save('latest');
      emit('running',improved?'整场实测更快，已保存策略':'正在用整场驾驶反馈探索新策略');
    }
    if(!command) await verify();
    save('latest');
    parentPort.postMessage({type:'done',patch:{...stats(),
      status:command==='pause'?'paused':command?'stopped':'completed',message:command?'已保存最快策略':'训练与固定条件复测已完成'}});
  }
} catch(error) { parentPort.postMessage({type:'error',message:error.message}); }
finally { parentPort.close(); }
