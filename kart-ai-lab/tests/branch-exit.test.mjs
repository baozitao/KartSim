import test from 'node:test';
import assert from 'node:assert/strict';
import { branchFeatures, branchAction, compareBranches } from '../src/branch-exit.mjs';

test('matches local driving state across locations and abstains after a large slip change',()=>{
  const obs=Array(28).fill(0);
  const state={driftActive:true};
  const sample={features:branchFeatures(obs,state),radius:.02,action:8,hold:3};
  assert.equal(branchAction(obs.with(6,.9).with(7,1),state,[sample]),sample);
  assert.equal(branchAction(obs.with(1,.7),state,[sample]),undefined);
  assert.equal(branchAction(obs,{boostActive:true},[sample]),undefined);
});

test('a local escape must remove a collision without giving up most of the forward progress',()=>{
  const current={collisions:1,distance:34,speed:170};
  assert.ok(compareBranches(current,{collisions:0,distance:35,speed:180})>0);
  assert.equal(compareBranches(current,{collisions:0,distance:10,speed:90}),-Infinity);
  assert.equal(compareBranches(current,{collisions:1,distance:50,speed:200}),-Infinity);
});
