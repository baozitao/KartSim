import test from 'node:test';
import assert from 'node:assert/strict';
import { movementReward, longDrifts, nitroRank } from '../src/fresh-nitro.mjs';

test('gives credit for physically measured charge and moving boost, never a parked boost',()=>{
  const frame={advance:3,dt:64,charge:100,gauge:3900,boostedMs:64,speedKmh:190};
  assert.ok(movementReward(frame)>movementReward({...frame,charge:0}));
  assert.equal(movementReward({...frame,advance:0}),0);
  assert.ok(longDrifts.some(action=>action.frames>4));
  assert.equal(nitroRank({completed:false,nitroCoverage:1}),-Infinity);
});

test('practice reaches its time limit as a truncated transition and can immediately reset',async()=>{
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const env=await createRecordedEnvironment({...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'nitro-ppo-v1'});
  const [start]=env.practiceStarts;
  const observation=env.reset(0,{...start,speed:48,gauge:.6,stock:1,trainingWindowMs:64});
  assert.equal(observation.length,32);
  const next=env.step(0);
  assert.equal(next.done,true);
  assert.equal(next.truncated,true);
  assert.equal(next.result.reason,'practice-window');
  env.reset();
  assert.equal(env.step(0).done,false);
});
