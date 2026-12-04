import test from 'node:test';
import assert from 'node:assert/strict';
import { NitroCycle, raceScore } from '../src/nitro-cycle.mjs';

test('measures real boost, credits charge once, and includes start/finish gaps', () => {
  const cycle = new NitroCycle();
  cycle.frame(100, false);
  cycle.charge(100, 0);
  cycle.spray(300, 0);
  cycle.frame(300, false);
  cycle.frame(700, true);
  cycle.spray(750, 0);
  cycle.frame(1100, true);
  cycle.frame(1800, false);
  assert.deepEqual(cycle.summary(), {
    boostedMs: 800, nitroCoverage: 800 / 1800, longestNitroGapMs: 700, cleanChargeSprays: 1,
  });
});

test('whole-race score rewards coverage and shorter gaps with a clean charge-to-boost', () => {
  const base = { completed: true, timeMs: 133296, collisions: 3,
    nitroCoverage: .25, longestNitroGapMs: 28000, cleanChargeSprays: 5 };
  assert.ok(raceScore({...base, timeMs: 133596, nitroCoverage: .30, longestNitroGapMs: 22000, cleanChargeSprays: 6}) > raceScore(base));
  assert.ok(raceScore({...base, completed: false, nitroCoverage: 1}) < raceScore(base));
  assert.ok(raceScore({...base, timeMs: 140000, nitroCoverage: .26}) < raceScore(base));
});
