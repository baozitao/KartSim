import path from 'node:path';
import { parentPort,workerData } from 'node:worker_threads';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { TechniqueDriver,techniqueTrials,nitroTrials } from './techniques.mjs';
import { NITRO_MODE,raceScore } from './nitro-cycle.mjs';
import { assertCompatible,summarizeEvaluation } from './policy.mjs';
import { atomicJson,readJson,taskDir } from './storage.mjs';

const {task,checkpointFile}=workerData, config=task.config;
const source=readJson(checkpointFile), dir=taskDir(task.id);
const nitroTraining=config.trainingMode===NITRO_MODE;
const referenceReplay=readJson(path.join(path.dirname(checkpointFile),'best-replay.json'),null);
const benchmarkOffset=source.progress?.benchmarkOffset ?? referenceReplay?.controls?.startOffset ?? 0.35;
let command,driver;
parentPort.on('message',m=>{if (m.type==='pause'||m.type==='stop') command=m.type;});
const send=message=>parentPort.postMessage(message);
const resumed=task.pendingEvaluation
  ? readJson(path.join(dir,'latest.json'),null)?.progress ?? task
  : source.taskId===task.id ? source.progress : task;
let steps=resumed.steps||0, iteration=resumed.iteration||0, episodes=resumed.episodes||0;
let bestScore=resumed.bestScore??-Infinity, benchmark=resumed.benchmark??null;
let bestMs=resumed.bestMs??null, evaluation=resumed.evaluation||null, history=resumed.history||[];
const began=Date.now(), stats=()=>({steps,iteration,episodes,bestMs,evaluation,history,
  ...(nitroTraining ? { benchmarkOffset, benchmark, bestScore:Number.isFinite(bestScore)?bestScore:null } : {}),
  trainedMs:(resumed.trainedMs||0)+(task.pendingEvaluation ? 0 : Date.now()-began)});
const logProgress=(status,message)=>send({type:'progress',patch:{status,message,...stats(),signature:driver.env.signature}});
const finalStatus=()=>command==='pause'?'paused':command==='stop'?'stopped':'completed';

async function save(kind) {
  atomicJson(path.join(dir,kind+'.json'),{...source,config,taskId:task.id,savedAt:new Date().toISOString(),
    signature:driver.env.signature,progress:stats(),technique:await driver.serialize()});
}

async function race(offset, overrides = new Map(), capture = true) {
  const {env,gates}=driver, run=driver.reset(offset,capture), starts=[];
  let gate=0, turns=0;
  while(!env.done&&!command) {
    const at=env.courseProgress(), upcoming=gates[gate];
    if(upcoming && at>=upcoming.start && at<upcoming.end) {
      const choice=overrides.get(gate) ?? driver.choose(run.observation,gate);
      starts.push({gate,offset,choice,features:driver.features(run.observation,gate),
        ...(nitroTraining ? {} : { prefix:run.controls.slice() })});
      driver.segment(run,upcoming,choice); gate++;
    } else {
      if(upcoming&&at>=upcoming.end) gate++;
      driver.apply(run,driver.original(run));
    }
    if(++turns%32===0) await yieldLoop();
  }
  const replay=driver.replay(run);
  return {starts,replay,result:{...replay.result,offset,techniques:replay.techniques}};
}

function summarizeRace(result) {
  const { timeMs, completed, collisions, techniques } = result;
  return { timeMs,completed,collisions,...techniques };
}

async function evaluate() {
  logProgress('evaluating','正在复测两圈并统计实际触发');
  const offsets=config.evaluationEpisodes===1?[0]:Array.from({length:config.evaluationEpisodes},(_,i)=>(i/(config.evaluationEpisodes-1)-0.5)*0.8);
  // Preserve the independently verified benchmark's starting position in comparisons.
  if (!offsets.includes(benchmarkOffset)) offsets.push(benchmarkOffset);
  const races=[];
  for (const offset of offsets) {
    const item=await race(offset);
    if(command) return [];
    races.push(item);
  }
  const results=races.map(r=>r.result);
  const reference=races.find(r=>r.result.offset===benchmarkOffset);
  if(nitroTraining && !benchmark) benchmark=summarizeRace(reference.result);
  const next={...summarizeEvaluation(results),atSteps:steps,episodes:results,startOffsets:offsets,
    ...(nitroTraining ? { benchmark, comparable:summarizeRace(reference.result) } : {}) };
  evaluation=next;
  const finished=races.filter(r=>r.result.completed).sort((a,b)=>a.result.timeMs-b.result.timeMs);
  const fastest=nitroTraining ? (reference.result.completed ? reference : undefined) : finished[0];
  if(!fastest)return races.flatMap(r=>r.starts);
  const replay={...fastest.replay,run:{phase:'evaluation',checkpoint:'latest',trainingSteps:steps,iteration,recordedAt:new Date().toISOString()}};
  atomicJson(path.join(dir,'latest-replay.json'),replay);
  const objective=nitroTraining ? raceScore(summarizeRace(fastest.result)) : -fastest.result.timeMs;
  const improves=nitroTraining ? objective>bestScore && fastest.result.timeMs<=benchmark.timeMs
    : bestMs===null||fastest.result.timeMs<bestMs;
  if(improves) {
    bestMs=fastest.result.timeMs;
    bestScore=objective;
    atomicJson(path.join(dir,'best-replay.json'),{...replay,run:{...replay.run,checkpoint:'best'}});
    await save('best');
  }
  return races.flatMap(r=>r.starts);
}

function trial(context, choice) {
  const run=driver.reset(context.offset), {env}=driver;
  for (const [from,to,id] of context.prefix) driver.apply(run,id,(to-from)/16);
  const before=run.controls.length;
  const result=driver.segment(run,driver.gates[context.gate],choice);
  return {...result, used:run.controls.length-before,done:env.done};
}

async function trainNitro() {
  while(steps<config.totalSteps&&!command) {
    let incumbent=await race(benchmarkOffset,new Map(),false);
    if(command||!incumbent.result.completed||!incumbent.starts.length) break;
    const offset=iteration%incumbent.starts.length;
    const gate=incumbent.starts[offset].gate;
    const candidates=nitroTrials(gate,driver,Math.floor(iteration/driver.gates.length));
    const baseline=new Map(incumbent.starts.map(start=>[start.gate,start.choice]));
    const original=baseline.get(gate);
    let selected=original;
    let score=raceScore(summarizeRace(incumbent.result));
    for(const choice of candidates) {
      if(command||steps>=config.totalSteps) break;
      if(choice===original) continue;
      const trial=await race(benchmarkOffset,new Map(baseline).set(gate,choice),false);
      if(command) break;
      steps+=trial.result.steps; episodes++;
      const outcome=summarizeRace(trial.result), value=raceScore(outcome);
      if(outcome.completed && outcome.timeMs<=benchmark.timeMs && value>score) {
        score=value; selected=choice; incumbent=trial;
      }
      logProgress('running',`氮气循环整场试跑 · 第 ${gate+1} 个区段 · ${episodes} 次`);
    }
    if(command) break;
    if(selected!==original) {
      const before=await driver.serialize();
      driver.permitted[gate].add(selected);
      await driver.fit(incumbent.starts);
      const after=await race(benchmarkOffset,new Map(),false);
      if(command || !after.result.completed || raceScore(summarizeRace(after.result))+1e-9<score ||
          after.result.timeMs>benchmark.timeMs) driver.restore(before);
      console.log(JSON.stringify({gate, candidate:selected, trial:summarizeRace(incumbent.result),
        policy:summarizeRace(after.result)}));
    }
    iteration++;
    await evaluate();
    history.push({iteration,steps,loss:0,reward:bestScore, bestMs,medianMs:evaluation?.medianMs});
    if(history.length>1000) history=history.slice(-1000);
    await save('latest');
  }
}

try {
  driver=await TechniqueDriver.create(config,source);
  assertCompatible(source,driver.env.signature);
  let contexts=await evaluate();
  if(task.pendingEvaluation) {
    send({type:'done',patch:{...stats(),status:command?finalStatus():task.pendingEvaluation.returnStatus,
      message:command?'技巧复测已中断':'技巧复测已完成，可查看按键和实际触发次数'}});
  } else if(nitroTraining) {
    await trainNitro();
    await save('latest');
    send({type:'done',patch:{...stats(),status:finalStatus(),message:command?'整场训练检查点已保存':'氮气循环训练和两圈复测完成'}});
  } else {
    while(steps<config.totalSteps&&!command&&contexts.length) {
      const data=[];
      logProgress('running','正在试跑快拉、双喷和连喷的按键时序');
      const startIndex=iteration%contexts.length;
      for(let n=0;n<contexts.length&&!command&&steps<config.totalSteps;n++) {
        const context=contexts[(startIndex+n)%contexts.length];
        const prior=trial(context,context.choice);
        steps+=prior.used; episodes++;
        let best={...prior,choice:context.choice};
        for(const choice of techniqueTrials(context.gate,driver,iteration).filter(i=>i!==context.choice)) {
          if (steps>=config.totalSteps||command) break;
          const next=trial(context,choice);
          steps+=next.used;episodes++;
          if(next.reached && next.hits<=prior.hits && next.timeMs<=prior.timeMs+288 && next.score>best.score)
            best={...next,choice};
          await yieldLoop();
        }
        if(best.choice!==context.choice) driver.permitted[context.gate].add(best.choice);
        data.push({features:context.features,choice:best.choice});
        logProgress('running','正在比较通过同一出弯点的用时和技能触发');
      }
      if(data.length) {
        await driver.fit(data);
        iteration++;
        await save('latest');
      }
      if(command) break;
      contexts=await evaluate();
      history.push({iteration,steps,loss:0,reward:0,bestMs,medianMs:evaluation?.medianMs});
      if(history.length>1000) history=history.slice(-1000);
      await save('latest');
    }
    await save('latest');
    send({type:'done',patch:{...stats(),status:finalStatus(),message:command?'技巧检查点已保存，可继续训练':'技巧训练及两圈复测已完成'}});
  }
} catch(e) { send({type:'error',message:e.message}); }
finally { driver?.dispose(); parentPort.close(); }
