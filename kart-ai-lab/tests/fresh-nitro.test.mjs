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

test('continuous PPO preserves inherited features while updating its output layers', async () => {
  const {FreshPolicy}=await import('../src/fresh-policy.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const policy=new FreshPolicy({...DEFAULT_CONFIG,trainingMode:'nitro-ppo-continuous-v1'});
  try {
    const observation=Array(32).fill(0);
    observation[9]=1; observation[11]=1; observation[13]=1; observation[15]=1;
    const before=await policy.serialize();
    const decision=policy.predict(observation);
    policy.update([{observation,...decision,reward:1,done:true}],0);
    const after=await policy.serialize();
    assert.deepEqual(after.weights.slice(0,4),before.weights.slice(0,4));
    assert.notDeepEqual(after.weights.slice(6),before.weights.slice(6));
  } finally {
    policy.dispose();
  }
});
