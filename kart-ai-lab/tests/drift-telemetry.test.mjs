import test from 'node:test';
import assert from 'node:assert/strict';
import { DriftTelemetry } from '../src/drift-telemetry.mjs';

test('credits physical charge across small frames and through release, exactly once per spray',()=>{
  const telemetry=new DriftTelemetry();
  telemetry.attempt();
  telemetry.frame(16,0,4,true);
  telemetry.frame(32,0,2,true);
  telemetry.frame(48,0,0,true);
  telemetry.spray(600,0);
  telemetry.spray(700,0);
  telemetry.frame(800,0,5,true);
  telemetry.spray(900,1);
  telemetry.frame(1000,1,12,false);
  telemetry.spray(1100,1);
  assert.deepEqual(telemetry.summary(),{driftAttempts:1,chargedDrifts:2,measuredDriftCharge:11,measuredDriftSprays:1});
});
