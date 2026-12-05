import test from 'node:test';
import assert from 'node:assert/strict';
import { NitroProvenance, delayedCredit, matchedScenarios } from '../src/matched-drift.mjs';

test('spending starter stock does not receive drift credit; credit follows the queued bottle',()=>{
  const trace=new NitroProvenance();
  trace.reset(1); trace.commit(500); trace.fill(true,3900);
  trace.consume(1); assert.equal(trace.creditedUses,0);
  trace.consume(2); assert.equal(trace.creditedUses,1);
  trace.fill(true,3900); trace.consume(3); assert.equal(trace.creditedUses,1);
});

test('delayed credit requires the drift bottle to be used and an actual progress gain',()=>{
  const grip={distance:200,collisions:0};
  assert.equal(delayedCredit(grip,{distance:207,collisions:0,driftBottlesUsed:1}),7);
  assert.equal(delayedCredit(grip,{distance:207,collisions:0,driftBottlesUsed:0}),0);
  assert.equal(delayedCredit(grip,{distance:207,collisions:1,driftBottlesUsed:1}),0);
  assert.equal(delayedCredit(grip,{distance:198,collisions:0,driftBottlesUsed:1}),0);
});

test('seed repeats the whole training plan and a different seed changes both approach and sampling',()=>{
  const first=matchedScenarios(36), second=matchedScenarios(73);
  assert.deepEqual(first,matchedScenarios(36));
  assert.notDeepEqual(first,second);
  assert.ok(first.some(scenario=>scenario.speedScale<1));
  assert.ok(first.some(scenario=>scenario.speedScale>1));
  assert.notDeepEqual(first.map(s=>s.offset),second.map(s=>s.offset));
});

test('a chain counts newly earned and spent bottles, not two bottles saved in advance',()=>{
  const trace=new NitroProvenance();
  trace.reset(1);
  trace.commit(900); trace.fill(true,3900);
  trace.commit(900); trace.fill(true,3900);
  trace.consume(3);
  assert.equal(trace.longestChain,1);
  trace.commit(900); trace.fill(true,3900); trace.consume(4);
  assert.equal(trace.longestChain,2);
  trace.fill(true,3900); trace.consume(5);
  assert.equal(trace.chain,0);
});

test('nitro accounting distinguishes committed drift charge, overflow and unavailable slots',()=>{
  const trace=new NitroProvenance();
  trace.reset();
  trace.commit(450,900);
  trace.fill(false,3900);
  assert.equal(trace.summary().driftGaugeCommitted,450);
  assert.equal(trace.summary().driftGaugeOverflow,450);
  assert.equal(trace.summary().nitroBottlesDiscarded,1);
  assert.equal(trace.summary().driftBottlesUsed,0);
});

test('collision-added gauge is tracked separately from lost drift earnings',()=>{
  const trace=new NitroProvenance();
  trace.reset();
  trace.accumulate(0,600);
  trace.commit(400,60000,trace.pendingEarnedGauge);
  assert.equal(trace.summary().driftGaugeOverflow,200);
  assert.equal(trace.summary().driftGaugeCollisionOverflow,59400);
});
