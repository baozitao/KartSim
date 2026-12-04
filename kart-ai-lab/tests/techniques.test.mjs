import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { KartEnvironment } from '../src/simulator.mjs';
import { Policy } from '../src/policy.mjs';
import { TechniqueDriver,validateTechnique } from '../src/techniques.mjs';
import { controlDocument } from '../public/controls.js';

test('技巧模式保留原驾驶时序并按物理触发记录小喷', async()=>{
  const config={...DEFAULT_CONFIG,vehicleId:1574};
  const initial=new Policy(config);
  const weights=[[29,18],[18],[18,37],[37]].map(shape=>({shape,values:Array(shape.reduce((a,b)=>a*b)).fill(0)}));
  const technique={gates:[{start:50,hit:100,end:200}],permitted:[[0]],weights};
  const checkpoint={config,policy:await initial.serialize(),technique};
  initial.dispose();

  const plain=await KartEnvironment.create(config);
  const driver=await TechniqueDriver.create(config,checkpoint);
  try {
    const run=driver.reset(0.35);
    plain.reset(0.35);
    for (const action of [0,1,2,3,0,8,11]) {
      driver.apply(run,action);
      assert.deepEqual(run.observation,plain.step(action).observation);
    }
    assert.deepEqual(driver.env.poses,plain.poses);
    driver.apply(run,11,1);
    driver.apply(run,0,1);
    assert.equal(run.mini,0,'重按油门没有现成的小喷窗口时不计数');

    driver.apply(run,11,1);
    driver.env.vehicle.runtime.driftLifecycleB50=0.5;
    driver.apply(run,0,1);
    assert.equal(run.mini,1,'游戏实际进入漂移小喷状态才计数');
    const replay=driver.replay(run);
    const operations=controlDocument(replay).operations;
    assert.equal(operations.at(-1).durationMs,16);
    assert.equal(replay.techniques.mini,1);
    assert.equal(operations.at(-1).commands[0].kind,'forward-down');
    assert.throws(()=>validateTechnique(technique,{...config,vehicleId:373}),/黑骑士迅/);
  } finally {driver.dispose();}
});
