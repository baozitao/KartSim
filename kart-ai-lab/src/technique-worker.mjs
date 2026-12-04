import path from 'node:path';
import { parentPort,workerData } from 'node:worker_threads';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { TechniqueDriver,techniqueTrials } from './techniques.mjs';
import { assertCompatible,summarizeEvaluation } from './policy.mjs';
import { atomicJson,readJson,taskDir } from './storage.mjs';

const {task,checkpointFile}=workerData, config=task.config;
const source=readJson(checkpointFile), dir=taskDir(task.id);
let command,driver;
parentPort.on('message',m=>{if (m.type==='pause'||m.type==='stop') command=m.type;});
const send=message=>parentPort.postMessage(message);
const resumed=source.taskId===task.id ? source.progress : task;
let steps=resumed.steps||0, iteration=resumed.iteration||0, episodes=resumed.episodes||0;
let bestMs=resumed.bestMs??null, evaluation=resumed.evaluation||null, history=resumed.history||[];
const began=Date.now(), stats=()=>({steps,iteration,episodes,bestMs,evaluation,history,trainedMs:(resumed.trainedMs||0)+Date.now()-began});
const logProgress=(status,message)=>send({type:'progress',patch:{status,message,...stats(),signature:driver.env.signature}});
const finalStatus=()=>command==='pause'?'paused':command==='stop'?'stopped':'completed';

async function save(kind) {
  atomicJson(path.join(dir,kind+'.json'),{...source,config,taskId:task.id,savedAt:new Date().toISOString(),
    signature:driver.env.signature,progress:stats(),technique:await driver.serialize()});
}

async function race(offset) {
  const {env,gates}=driver, run=driver.reset(offset), starts=[];
  let gate=0, turns=0;
  while(!env.done&&!command) {
    const at=env.courseProgress(), upcoming=gates[gate];
    if(upcoming && at>=upcoming.start && at<upcoming.end) {
      const choice=driver.choose(run.observation,gate);
      starts.push({gate,offset,choice,features:driver.features(run.observation,gate),prefix:run.controls.slice()});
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

async function evaluate() {
  logProgress('evaluating','正在复测两圈并统计实际触发');
  const offsets=config.evaluationEpisodes===1?[0]:Array.from({length:config.evaluationEpisodes},(_,i)=>(i/(config.evaluationEpisodes-1)-0.5)*0.8);
  // Preserve the independently verified benchmark's starting position in comparisons.
  if (!offsets.includes(0.35)) offsets.push(0.35);
  const races=[];
  for (const offset of offsets) {
    const item=await race(offset);
    if(command) return [];
    races.push(item);
  }
  const results=races.map(r=>r.result);
  const next={...summarizeEvaluation(results),atSteps:steps,episodes:results,startOffsets:offsets};
  evaluation=next;
  const finished=races.filter(r=>r.result.completed).sort((a,b)=>a.result.timeMs-b.result.timeMs);
  const fastest=finished[0];
  if(!fastest)return races.flatMap(r=>r.starts);
  const replay={...fastest.replay,run:{phase:'evaluation',checkpoint:'latest',trainingSteps:steps,iteration,recordedAt:new Date().toISOString()}};
  atomicJson(path.join(dir,'latest-replay.json'),replay);
  if(bestMs===null||fastest.result.timeMs<bestMs) {
    bestMs=fastest.result.timeMs;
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

try {
  driver=await TechniqueDriver.create(config,source);
  assertCompatible(source,driver.env.signature);
  let contexts=await evaluate();
  if(task.pendingEvaluation) {
    send({type:'done',patch:{...stats(),status:command?finalStatus():task.pendingEvaluation.returnStatus,
      message:command?'技巧复测已中断':'技巧复测已完成，可查看按键和实际触发次数'}});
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
