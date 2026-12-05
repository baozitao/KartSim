import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultStateRace, validateStateRace, wantsInstant } from '../src/state-race-policy.mjs';

test('EX decisions respect available charge and live speed and heading', () => {
  const observation=Array(28).fill(0);
  const vehicle={tuning:{instAccelGaugeLength:1000,instAccelGaugeMinUsable:250},
    runtime:{instantGauge:300,instantAccelerationActive:false,cachedDisplaySpeedKmh:205}};
  const settings=validateStateRace({...defaultStateRace,instantMin:180,instantAngle:.15});
  assert.equal(wantsInstant(settings,observation,vehicle),true);
  observation[10]=.3;
  assert.equal(wantsInstant(settings,observation,vehicle),false);
  observation[10]=0;
  vehicle.runtime.instantGauge=249;
  assert.equal(wantsInstant(settings,observation,vehicle),false);
  assert.throws(()=>validateStateRace({...settings,instantGauge:NaN}));
});
