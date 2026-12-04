import * as tf from '@tensorflow/tfjs';
import { Policy } from './policy.mjs';
import { TECHNIQUE_ACTIONS, createTechniqueEnvironment } from './technique-environment.mjs';

import { DriftTelemetry } from './drift-telemetry.mjs';
import { NitroCycle, NITRO_MODE } from './nitro-cycle.mjs';

export const TECHNIQUE_MODE = 'technique-v1';
const drift = d => d < 0 ? 3 : 4;
const grip = d => d < 0 ? 1 : 2;
const lift = d => d < 0 ? 14 : 15;
const driftLift = d => d < 0 ? 12 : 13;
const nitro = d => d < 0 ? 6 : d > 0 ? 7 : 5;
const macro = (name, waves, spray = true) => ({ name, waves, spray });
const macros = [macro('原策略', [], false)];
for (const d of [-1, 1]) {
  macros.push(
    macro('短漂最佳化', [[drift(d), 8], [grip(-d), 3]]),
    macro('中漂集气', [[drift(d), 23], [grip(-d), 4]]),
    macro('长拖保速', [[drift(d), 35], [grip(-d), 5]]),
    macro('快拉', [[drift(d), 17], [drift(-d), 3], [grip(-d), 8]]),
    macro('双喷', [[drift(d), 20], [grip(-d), 5], [lift(-d), 1], [grip(-d), 7], [driftLift(d), 7], [grip(-d), 7]]),
    macro('喷气起漂', [[d < 0 ? 16 : 17, 1], [drift(d), 22], [grip(-d), 5]]),
  );
}
const candidates = macros.flatMap((_, id) => id === 0 ? [{ id, delay: 0 }] : [0, 6, 12].map(delay => ({ id, delay })));
for (const d of [-1, 1]) {
  for (const [hold, counter, release, repeat] of [[13, 2, 1, 1], [18, 4, 2, 1], [20, 6, 1, 2], [26, 8, 2, 2], [22, 6, 2, 3], [30, 10, 3, 3]]) {
    const name = ['','快拉小喷','双喷','连喷'][repeat];
    const waves = [[drift(d), hold], [grip(-d), counter + 8, 'mini-ready'], [lift(-d), release], [grip(-d), 7]];
    for (let i = 1; i < repeat; i++)
      waves.push([drift(d), 10 + i * 3], [grip(-d), counter + 8, 'mini-ready'], [lift(-d), release], [grip(-d), 10]);
    const id = macros.push(macro(name, waves)) - 1;
    for (const delay of [0, 4, 8, 12]) candidates.push({ id, delay });
  }
}

const legacyWidth = candidates.length;
for (const direction of [-1, 1]) {
  for (const hold of [8, 14, 22, 32]) {
    for (const counter of [3, 7]) {
      const plan = macro('集气接喷氮', [[drift(direction), hold], [grip(-direction), counter]]);
      const id = macros.push({ ...plan, chain: true }) - 1;
      for (const delay of [0, 4, 8, 14]) candidates.push({ id, delay });
    }
  }
}

export function isTechniqueMode(mode) {
  return mode === TECHNIQUE_MODE || mode === NITRO_MODE;
}

export function validateTechnique(selector, config) {
  if (config.trackId !== 'village_R01' || config.vehicleId !== 1574 || config.laps !== 2 || config.referenceId)
    throw new Error('技巧专项目前支持城镇高速公路、黑骑士迅、两圈且无参考录像');
  const gates = selector?.gates;
  if (!Array.isArray(gates) || gates.length < 1 || gates.length > 16 ||
      gates.some((g, i) => ![g.start, g.hit, g.end].every(Number.isFinite) || !(0 <= g.start && g.start < g.hit &&
        g.hit < g.end && g.end <= 7600 && (!i || g.start > gates[i - 1].end))))
    throw new Error('无效的技巧训练弯道');
  if (selector.baseGuidance !== undefined && (!Number.isFinite(selector.baseGuidance) || selector.baseGuidance < 0 || selector.baseGuidance > 8))
    throw new Error('无效的基础路线引导');
  const width = selector?.weights?.[3]?.shape?.[0];
  if (!Number.isInteger(width) || width < 37 || width > candidates.length ||
      !Array.isArray(selector.weights) || selector.weights.length !== 4 ||
      !Array.isArray(selector.permitted) || selector.permitted.length !== gates.length ||
      selector.permitted.some(ids => !Array.isArray(ids) || !ids.includes(0) || ids.some(id => !Number.isInteger(id) || id >= width || id < 0)))
    throw new Error('无效的技巧选招模型');
  const shapes = [[28 + gates.length, 18], [18], [18, width], [width]];
  if (selector.weights.some(({shape,values}, i) => JSON.stringify(shape) !== JSON.stringify(shapes[i]) ||
      !Array.isArray(values) || values.length !== shape.reduce((x,y)=>x*y,1) || values.some(x=>!Number.isFinite(x))))
    throw new Error('无效的技巧选招权重');
  return selector;
}

export class TechniqueDriver {
  static async create(config, checkpoint) {
    const selector = validateTechnique(checkpoint.technique, config);
    const env = await createTechniqueEnvironment(config);
    return new TechniqueDriver(env, config, checkpoint, selector);
  }

  constructor(env, config, checkpoint, selector) {
    this.env = env;
    this.gates = selector.gates;
    this.config = config;
    this.nitroTraining = config.trainingMode === NITRO_MODE;
    this.baseGuidance = selector.baseGuidance ?? checkpoint.config.guidance;
    this.policy = new Policy({ ...checkpoint.config, guidance:this.baseGuidance }, checkpoint.policy);
    this.permitted = selector.permitted.map(ids=>new Set(ids));
    this.width = config.trainingMode === NITRO_MODE ? candidates.length : Math.max(legacyWidth, selector.weights[3].shape[0]);
    const allowed = new Set(selector.permitted.flat());
    const layers = selector.weights.map(({shape,values}, index)=>tf.tensor(
      this.nitroTraining && index === 3 ? values.map((value, id)=>allowed.has(id) ? value : Math.max(-1, value)) : values, shape));
    this.model = tf.sequential({ layers: [
      tf.layers.dense({ inputShape:[28 + selector.gates.length], units:18, activation:'tanh' }),
      tf.layers.dense({ units:this.width, activation:'softmax' }),
    ] });
    tf.tidy(() => {
      const pad = this.width - selector.weights[3].shape[0];
      this.model.setWeights([layers[0],layers[1],tf.pad(layers[2],[[0,0],[0,pad]]),
        tf.pad(layers[3],[[0,pad]],this.nitroTraining ? -1 : -8)]);
    });
    layers.forEach(t=>t.dispose());
    const recordPose = env.recordPose.bind(env);
    const record = env.record.bind(env);
    env.record = () => { if (this.capture) record(); };
    const vehicle = env.vehicle, accumulate = vehicle.accumulateDriftGauge;
    vehicle.accumulateDriftGauge = (...args) => {
      const before=vehicle.runtime.pendingGauge;
      const result=accumulate.apply(vehicle,args);
      this.frameDriftCharge+=Math.max(0,vehicle.runtime.pendingGauge-before);
      return result;
    };
    env.recordPose = () => {
      if (this.capture) recordPose();
      const state = env.vehicle.runtime.physicsState;
      this.driftTelemetry.frame(env.elapsed,vehicle.runtime.resultCrashCount,this.frameDriftCharge,this.frameDriftCharge>0&&vehicle.displaySpeedKmh()>=150);
      this.frameDriftCharge=0;
      this.nitroCycle.frame(env.elapsed, state === 3 || state === 4 || state === 10);
    };
    this.model.compile({optimizer:tf.train.adam(this.nitroTraining ? 0.012 : Math.min(0.015, Math.max(0.001, config.learningRate*10))),loss:'categoricalCrossentropy'});
  }

  reset(offset, capture = true) {
    this.capture = capture;
    this.nitroCycle = new NitroCycle();
    this.driftTelemetry = new DriftTelemetry();
    this.frameDriftCharge=0;
    return { observation:this.env.reset(offset), controls:[], commands:[], capture, offset, nitro:0, mini:0,
      fastPull:0, double:0, chain:0, cycles:0, charge:0, lastCharge:-Infinity, collisionAtCharge:0 };
  }

  apply(run, id, frames=4) {
    const v = this.env.vehicle, r = v.runtime, oldCharge = r.pendingGauge, oldNitro = r.resultBoosterCount;
    const start = this.env.elapsed, speed = v.displaySpeedKmh(), handle = v.handleDrivingCommand;
    const driverTelemetry=this.driftTelemetry;
    v.handleDrivingCommand = function(command, input) {
      const before = r.driftLifecycleB44;
      const value = handle.call(this,command,input);
      if (run.capture) run.commands.push({timeMs:start,...command});
      if (command.kind === 'drift-start') driverTelemetry.attempt();
      if (command.kind === 'forward-down' && r.physicsState === 2 && r.driftLifecycleB44 > before + 0.004)
        run.mini++;
      return value;
    };
    try { run.observation = this.env.step(id,frames).observation; }
    finally { v.handleDrivingCommand = handle; }
    if (run.capture) run.controls.push([start,this.env.elapsed,id]);
    const gain = r.pendingGauge-oldCharge;
    if (TECHNIQUE_ACTIONS[id].drift && speed >= 150 && gain > 10) {
      this.nitroCycle.charge(this.env.elapsed, r.resultCrashCount);
      run.charge+=gain; run.lastCharge=this.env.elapsed; run.collisionAtCharge=r.resultCrashCount;
    }
    if (r.resultBoosterCount > oldNitro) {
      this.nitroCycle.spray(this.env.elapsed, r.resultCrashCount);
      this.driftTelemetry.spray(this.env.elapsed,r.resultCrashCount);
      run.nitro+=r.resultBoosterCount-oldNitro;
      if (this.env.elapsed-run.lastCharge<=2200 && r.resultCrashCount===run.collisionAtCharge) run.cycles++;
    }
  }

  features(observation, gate) {
    return [...observation,...this.gates.map((_,i)=>i===gate?1:0)];
  }

  choose(observation, gate) {
    const values = tf.tidy(()=>this.model.predict(tf.tensor2d([this.features(observation,gate)])).dataSync());
    return [...this.permitted[gate]].reduce((a,b)=>values[b]>values[a]?b:a);
  }

  original(run) { return this.policy.predict(run.observation,true).action; }

  segment(run, gate, index) {
    const { env } = this, start=env.elapsed, hitsBefore=env.vehicle.runtime.resultCrashCount;
    const miniBefore=run.mini, chargeBefore=run.charge, cycleBefore=run.cycles, nitroBefore=run.nitro;
    const {id,delay}=candidates[index], plan=macros[id];
    const slot = ()=>env.vehicle.timeAttackSpeedSlots().some(s=>s===6||s===14);
    for (let i=0; i<delay && !env.done; i++) this.apply(run,this.original(run));
    for (const [action,frames,until] of plan.waves) {
      if (env.done) break;
      if ((action===16||action===17)&&!slot()) break;
      if (until === 'mini-ready') {
        for (let i=0; i<frames && !env.done && !(env.vehicle.runtime.driftLifecycleB50>0); i++)
          this.apply(run,action,1);
      } else this.apply(run,action,frames);
    }
    const miniCount=run.mini-miniBefore;
    if (miniCount>=2) run.double++;
    if (miniCount>=3) run.chain++;
    let tries=0;
    while (!env.done && env.courseProgress()<gate.end && env.elapsed-start<9000) {
      let action=this.original(run);
      const state = env.vehicle.runtime.physicsState;
      const canSpray = !plan.chain || state === 0 || state === 18;
      if (canSpray && plan.spray && tries<3 && env.courseProgress()>=gate.hit && slot() &&
          Math.abs(Math.atan2(run.observation[10],run.observation[11]))<(plan.chain ? 0.44 : 0.34) && (plan.chain || run.nitro===nitroBefore)) {
        action=nitro(TECHNIQUE_ACTIONS[action].steer); tries++;
      }
      this.apply(run,action);
    }
    const reached=env.courseProgress()>=gate.end, hits=env.vehicle.runtime.resultCrashCount-hitsBefore;
    const speed=env.vehicle.displaySpeedKmh(), time=env.elapsed-start, charge=run.charge-chargeBefore;
    const cycles=run.cycles-cycleBefore;
    // A fast, clean exit is primary. Give credit for actual events without rewarding key presses.
    const clean = reached && hits===0;
    const exitHeading = Math.abs(Math.atan2(run.observation[10],run.observation[11]));
    const fastPull = clean && plan.name.startsWith('快拉') && charge>=100 && speed>=160 && exitHeading<0.35;
    if (fastPull) run.fastPull++;
    const score = reached ? -time/1000-0.7*hits+(clean ? 0.004*speed+0.1*Math.min(1,charge/1000)+
      0.2*Math.min(1,cycles)+0.18*Math.min(3,miniCount)+(miniCount>=2?0.45:0)+(miniCount>=3?0.35:0) : 0) : -30-hits;
    return { score,reached,hits,mini:miniCount,cycles,fastPull,timeMs:time };
  }

  async fit(samples) {
    if (!samples.length) return;
    const x=tf.tensor2d(samples.map(s=>s.features));
    const y=tf.tidy(()=>tf.oneHot(tf.tensor1d(samples.map(s=>s.choice),'int32'),this.width));
    try { await this.model.fit(x,y,{epochs:this.nitroTraining ? 220 : 14,batchSize:Math.min(12,samples.length),shuffle:false,verbose:0}); }
    finally { x.dispose(); y.dispose(); }
  }

  async serialize() {
    return { gates:this.gates, baseGuidance:this.baseGuidance, permitted:this.permitted.map(s=>[...s]), weights:await Promise.all(
      this.model.getWeights().map(async t=>({shape:t.shape,values:Array.from(await t.data())}))) };
  }

  restore(selector) {
    this.permitted=selector.permitted.map(ids=>new Set(ids));
    tf.tidy(() => this.model.setWeights(selector.weights.map(({shape,values})=>tf.tensor(values,shape))));
  }

  replay(run) {
    const { env } = this;
    return { ...env.replay(), actions:TECHNIQUE_ACTIONS.map(a=>a.name),
      techniques:{ fastPull:run.fastPull, mini:run.mini,double:run.double,chain:run.chain,
        cycles:run.cycles,nitro:run.nitro, ...this.nitroCycle.summary(), ...this.driftTelemetry.summary() },
      controls:{ format:'kart-ai-controls-v1',source:'technique-selector',complete:true,startOffset:run.offset,
        columns:['startMs','endMs','actionId'],definitions:TECHNIQUE_ACTIONS.map((a,id)=>({id,name:a.name,
          forward:a.forward||0,reverse:a.reverse||0,steer:a.steer,drift:!!a.drift,boost:!!a.boost})),
        samples:run.controls, commands:run.commands } };
  }

  dispose() { this.policy.dispose(); this.model.dispose(); }
}

export function techniqueTrials(gate, driver, phase) {
  const start=37, width=driver.width, outside=[...driver.permitted[gate]];
  const priority=Array.from({length:6},(_,i)=>start+(phase*7+i*8+gate*3)%(width-start));
  return [...new Set([0,...outside,...priority])];
}

export function nitroTrials(gate, driver, phase) {
  const span = candidates.length - legacyWidth;
  const fresh = Array.from({length: 18}, (_, index) => legacyWidth + (phase * 19 + index * 7 + gate * 11) % span);
  const existing = Array.from({length: 6}, (_, index) => 1 + (phase * 13 + index * 11 + gate * 7) % (legacyWidth - 1));
  return [...new Set([0, ...driver.permitted[gate], ...fresh, ...existing])];
}
