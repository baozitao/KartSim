import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync, existsSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { FRESH_NITRO_MODE, CONTINUOUS_NITRO_MODE, usesFreshPolicy, nitroRank } from './fresh-nitro.mjs';
import { createRecordedEnvironment } from './recording.mjs';
import { FreshPolicy } from './fresh-policy.mjs';
import { Policy, assertCompatible, summarizeEvaluation } from './policy.mjs';
import { atomicJson, readJson, taskDir } from './storage.mjs';

let command = null;
parentPort.on('message', msg => { if (['pause', 'stop'].includes(msg.type)) command = msg.type; });
const send = data => parentPort.postMessage(data);
const { task, checkpointFile } = workerData;
const dir = taskDir(task.id), c = task.config;
const continuous = c.trainingMode===CONTINUOUS_NITRO_MODE;
let policy;
try {
  const env = await createRecordedEnvironment(c);
  const checkpoint = checkpointFile ? readJson(checkpointFile) : null;
  if (checkpoint) assertCompatible(checkpoint, env.signature);
  // Resuming the same task keeps counters. A child task starts its own budget.
  const resuming = checkpoint?.taskId===task.id;
  const progress = resuming ? checkpoint.progress : task;
  const bestFile = path.join(dir,'best.json');
  const legacyResume = continuous && resuming && !progress.protectedTraining;
  const start = legacyResume && existsSync(bestFile) ? readJson(bestFile) : checkpoint;
  policy = new (usesFreshPolicy(c.trainingMode)?FreshPolicy:Policy)(c, start?.policy);
  if (!continuous || start?.progress?.protectedTraining) await policy.restoreOptimizer(start?.policy);
  let steps = progress.steps || 0, iteration = progress.iteration || 0, episodes = progress.episodes || 0;
  let bestRank=progress.bestRank??-Infinity;
  let baseline = progress.baseline ?? null;
  let acceptedRun = progress.protectedTraining ? progress.acceptedRun : null;
  let acceptedUpdates = progress.acceptedUpdates ?? 0, rejectedUpdates = progress.rejectedUpdates ?? 0;
  const guardEnv = continuous ? await createRecordedEnvironment(c) : null;
  let bestMs = progress.bestMs ?? null, history = progress.history || [], evaluation = progress.evaluation || null;
  let trainedMs = progress.trainedMs || 0, lastTick = Date.now(), lastEmit = 0;
  let observation = env.reset(), practice=false;
  function nextEpisode() {
    const offset=(policy.rng.next()-.5)*.8;
    const starts=env.practiceStarts;
    practice=Boolean(starts?.length)&&episodes%3!==0;
    if(!practice) return env.reset(offset);
    const start=starts[Math.floor(policy.rng.next()*starts.length)];
    return env.reset(offset,{...start,speed:44+18*policy.rng.next(),stock:episodes%2,gauge:.15+.68*policy.rng.next()});
  }
  let lastResult = progress.lastResult || null;
  const stats = () => ({ steps, iteration, episodes, bestMs, ...(c.trainingMode===FRESH_NITRO_MODE?{bestRank:Number.isFinite(bestRank)?bestRank:null}:{}), history, evaluation, trainedMs, lastResult, ...(continuous?{baseline,acceptedRun,acceptedUpdates,rejectedUpdates,protectedTraining:true}:{}) });
  const recorded = (environment, phase) => ({ ...environment.replay(), run: {
    phase, checkpoint: 'latest', trainingSteps: steps, iteration, recordedAt: new Date().toISOString() } });
  const elapsedTick = () => { const now = Date.now(); trainedMs += now - lastTick; lastTick = now; };
  async function save(kind = 'latest') {
    elapsedTick();
    atomicJson(path.join(dir, `${kind}.json`), { format: 'kart-ai-checkpoint-v1',
      taskId: task.id, savedAt: new Date().toISOString(), signature: env.signature, config: c,
      progress: stats(), policy: await policy.serialize() });
  }
  async function emit(status = 'running', message = '正在采集驾驶经验') {
    elapsedTick(); send({ type: 'progress', patch: { ...stats(), status, message,
      stepsPerSecond: steps / Math.max(trainedMs / 1000, 1), signature: env.signature },
      live: { ...env.replay(false), frames: env.frames.slice(-300), route: undefined } });
    lastEmit = Date.now(); await yieldLoop();
  }
  async function driveEvaluation(environment, offset, message) {
    let obs = environment.reset(offset);
    while (!environment.done && !command) {
      obs = environment.step(policy.predict(obs,true).action).observation;
      if (environment.steps % 32 === 0) await yieldLoop();
      if (Date.now() - lastEmit > 1000) {
        elapsedTick(); send({type:'progress',patch:{...stats(),status:'evaluating',message},
          live:{...environment.replay(false),route:undefined,frames:environment.frames.slice(-300)}});
        lastEmit=Date.now();
      }
    }
    if (!command) return environment.result();
  }
  async function promote(replay, rank) {
    bestMs=replay.result.timeMs;
    bestRank=rank(replay.result);
    replay.run.checkpoint='best';
    atomicJson(path.join(dir,'best-replay.json'),replay);
    await save('best');
  }
  async function evaluate(initial=false) {
    const results = [], evalEnv = await createRecordedEnvironment(c);
    let fastestReplay = null, comparable;
    const rank = result => c.trainingMode===FRESH_NITRO_MODE ? nitroRank(result) : -result.timeMs;
    const offsets = Array.from({length:c.evaluationEpisodes}, (_,n) =>
      c.evaluationEpisodes===1 ? 0 : (n/(c.evaluationEpisodes-1)-0.5)*0.8);
    if (continuous) {
      const closest = offsets.reduce((best,value,index) => Math.abs(value)<Math.abs(offsets[best]) ? index : best,0);
      offsets.splice(closest,1);
      offsets.unshift(0);
    }
    await emit('evaluating', initial?'正在复测训练前模型':'正在整场评估');
    for (const [index,offset] of offsets.entries()) {
      const result=await driveEvaluation(evalEnv,offset,`整场评估 ${index + 1}/${offsets.length}`);
      if (!result) return;
      results.push(result);
      const replay = recorded(evalEnv, 'evaluation');
      if (continuous && index===0) comparable=result;
      if (result.completed && (!continuous||index===0) &&
          (!fastestReplay || rank(result)>rank(fastestReplay.result))) fastestReplay=replay;
      if (!continuous || index===0) atomicJson(path.join(dir, 'latest-replay.json'), replay);
      appendFileSync(path.join(dir, 'episodes.jsonl'), JSON.stringify({ at:new Date().toISOString(),
        kind:initial?'baseline':'evaluation', steps, index, ...result }) + '\n');
    }
    if (initial) baseline=comparable;
    if (continuous) acceptedRun=comparable;
    evaluation={...summarizeEvaluation(results),atSteps:steps,episodes:results,
      startOffsets:continuous?offsets:'固定 -0.4m 至 +0.4m；确定性策略',...(continuous?{comparable}:{})};
    if (fastestReplay && (bestMs===null || (c.trainingMode===FRESH_NITRO_MODE
        ? rank(fastestReplay.result)>bestRank : fastestReplay.result.timeMs<bestMs))) {
      await promote(fastestReplay,rank);
    }
    if (history.length) Object.assign(history.at(-1), {bestMs,completionRate:evaluation.completionRate,
      medianMs:evaluation.medianMs,evalBestMs:continuous?comparable?.timeMs:evaluation.bestMs});
    await save();
    await emit();
  }
  await emit();
  if (continuous&&!acceptedRun&&!command) await evaluate(!baseline);
  while (steps < c.totalSteps && !command) {
    const rollout = [];
    while (rollout.length < c.rolloutSteps && steps < c.totalSteps && !command) {
      const decision = policy.predict(observation);
      const transition = env.step(decision.action);
      rollout.push({ observation, ...decision, reward: transition.reward, span:transition.span, done: transition.done,
        truncated: transition.truncated, terminalValue: transition.truncated ? policy.predict(transition.observation, true).value : 0 });
      observation = transition.observation; steps++;
      if (transition.done) {
        episodes++; lastResult = transition.result;
        appendFileSync(path.join(dir, 'episodes.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: practice?'corner-practice':'train', steps, ...lastResult }) + '\n');
        if(!practice) atomicJson(path.join(dir, 'latest-replay.json'), recorded(env, 'training'));
        observation = nextEpisode();
      }
      if (Date.now() - lastEmit > 800) await emit();
      else if (steps % 16 === 0) await yieldLoop();
    }
    if (rollout.length && !command) {
      const before = continuous ? await policy.serialize() : null;
      const metrics = policy.update(rollout, policy.predict(observation, true).value);
      iteration++;
      let candidate, kept;
      if (continuous) {
        candidate=await driveEvaluation(guardEnv,0,'正在验证本次 PPO 更新的两圈成绩');
        kept=Boolean(candidate&&(candidate.completed
          ? !acceptedRun.completed || candidate.timeMs<acceptedRun.timeMs ||
            (candidate.timeMs===acceptedRun.timeMs&&candidate.collisions<=acceptedRun.collisions)
          : !acceptedRun.completed&&candidate.progress>acceptedRun.progress));
        if (kept) {
          acceptedRun=candidate;
          acceptedUpdates++;
        } else {
          const rngState=policy.rng.state;
          policy.dispose();
          policy=new FreshPolicy(c,{...before,rngState});
          await policy.restoreOptimizer(before);
          if (candidate) rejectedUpdates++;
        }
      }
      history.push({ iteration, steps, loss: metrics.loss, reward: rollout.reduce((s, r) => s + r.reward, 0) / rollout.length,
        bestMs, completionRate: evaluation?.completionRate ?? null, medianMs: evaluation?.medianMs ?? null,
        ...(candidate?{kept,candidateMs:candidate.completed?candidate.timeMs:null,candidateProgress:candidate.progress}:{}) });
      if (kept&&candidate.completed&&(bestMs===null||candidate.timeMs<bestMs)) {
        await promote(recorded(guardEnv,'evaluation'),result=>-result.timeMs);
        history.at(-1).bestMs=bestMs;
      }
      if (history.length > 2000) history = history.filter((_, i) => i % 2 === 0 || i > history.length - 500);
      await save(); await emit('running', kept===false
        ? '本次 PPO 更新未通过两圈验证，已恢复此前策略' : 'PPO 参数已更新，检查点已保存');
    }
    if (!command && (iteration % c.evaluationEvery === 0 || steps >= c.totalSteps)) await evaluate();
  }
  atomicJson(path.join(dir, 'live-replay.json'), recorded(env, 'training'));
  await save();
  const status = command === 'pause' ? 'paused' : command === 'stop' ? 'stopped' : 'completed';
  send({ type: 'done', patch: { ...stats(), status, message: status === 'completed' ? '训练预算已完成' : '检查点已保存，可继续训练' } });
} catch (e) {
  send({ type: 'error', message: e.message });
} finally {
  policy?.dispose(); parentPort.close();
}
