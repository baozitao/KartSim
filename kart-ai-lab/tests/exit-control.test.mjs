import test from 'node:test';
import assert from 'node:assert/strict';
import { exitAction, emptyExitWeights } from '../src/exit-control.mjs';

test('a learned exit changes with slip and wall clearance, and preserves the old action at zero weights',()=>{
  const obs=Array(28).fill(0);
  const weights=emptyExitWeights();
  assert.equal(exitAction(3,obs,{held:true},weights),3);
  weights[0][2]=1;
  weights[1][4]=1;
  obs[1]=.75;
  obs[19]=.1;
  obs[23]=.85;
  assert.equal(exitAction(3,obs,{held:true},weights),2);
  assert.equal(exitAction(3,obs.with(1,0),{held:true},weights),3);
});
