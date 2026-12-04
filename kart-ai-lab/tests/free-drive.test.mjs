import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseManeuver, drivingFeatures, zeroWeights } from '../src/free-drive.mjs';

test('policy changes boost decisions with inventory, irrespective of lap or segment location', () => {
  const input = Array(28).fill(0);
  input[0] = .64;
  const weights = zeroWeights();
  weights[1][0] = -0.1;
  weights[1][2] = .6;
  const decision = (stock, route) => {
    input[4] = stock / 3;
    input[6] = route;
    return chooseManeuver(0, input, { canBoost: stock > 0 }, weights);
  };
  assert.equal(decision(0, 0), 0);
  assert.equal(decision(1, 0), 5);
  assert.equal(decision(1, 1), 5);
  assert.deepEqual(drivingFeatures(input, 0), drivingFeatures(input.with(7, 1), 0));
});
