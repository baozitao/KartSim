export const FREE_DRIVE_MODE = 'free-drive-v1';
const WIDTH = 14;

export const zeroWeights = () => Array.from({ length: 3 }, () => Array(WIDTH).fill(0));

export function validateFreeDrive(weights, cadence) {
  if (!Array.isArray(weights) || weights.length !== 3 ||
      weights.some(row => !Array.isArray(row) || row.length !== WIDTH || row.some(value => !Number.isFinite(value))))
    throw new Error('无效的整圈自主策略权重');
  if (cadence !== undefined && (!Number.isInteger(cadence?.hold) || cadence.hold<1 || cadence.hold>9 ||
      !Number.isInteger(cadence?.recovery) || cadence.recovery<4 || cadence.recovery>38))
    throw new Error('无效的漂移时序');
}

const steering = action => [1,3,6,9,12,14,16].includes(action) ? -1
  : [2,4,7,10,13,15,17].includes(action) ? 1 : 0;
const isDrift = action => [3,4,12,13,16,17].includes(action);
const isBoost = action => [5,6,7,16,17].includes(action);

export function drivingFeatures(obs, base, state = {}) {
  return [1, obs[0], obs[4], obs[3], Math.abs(obs[8]), Math.abs(obs[10]),
    Math.abs(obs[12]), Math.abs(obs[14]), obs[21], Math.min(obs[19],obs[23]),
    state.driftActive || obs[5] ? 1 : 0, Math.abs(obs[1]), isDrift(base) ? 1 : 0, state.boostActive ? 1 : 0];
}

export function chooseManeuver(base, obs, state, weights) {
  const features = drivingFeatures(obs, base, state);
  const scores = weights.map(row => row.reduce((sum, w, i) => sum + w * features[i], 0));
  if (scores[1] > Math.max(0, scores[0], scores[2]) && state.canBoost)
    return steering(base) < 0 ? 6 : steering(base) > 0 ? 7 : 5;
  const steer = state.heldDriftSteer || steering(base) || (Math.abs(obs[10]) > .04 ? Math.sign(obs[10]) : 0);
  if (steer && scores[0] > Math.max(0, scores[2]) && (!state.canBoost || scores[0] >= scores[1]))
    return steer < 0 ? 3 : 4;
  if (scores[2] > 0 && (isDrift(base) || isBoost(base)))
    return steering(base) < 0 ? 1 : steering(base) > 0 ? 2 : 0;
  return base;
}

export function teachFromSamples(samples) {
  const weights = zeroWeights();
  for (const row of weights) row[0] = -1.5;
  for (let epoch = 0; epoch < 28; epoch++) {
    for (const { features, base, action, canBoost } of samples) {
      const targets = [isDrift(action) && !isDrift(base), isBoost(action) && !isBoost(base),
        (isDrift(base) || isBoost(base)) && !isDrift(action) && !isBoost(action)];
      for (let head = 0; head < weights.length; head++) {
        if (head === 1 && !canBoost) continue;
        const row = weights[head], score = row.reduce((sum, w, i) => sum + w * features[i], 0);
        const error = Number(targets[head]) - 1 / (1 + Math.exp(-score));
        const rate = targets[head] ? .022 : .003;
        for (let i = 0; i < row.length; i++) row[i] += rate * (error * features[i] - .0005 * row[i]);
      }
    }
  }
  return weights;
}

export function mutateWeights(weights, rng, step) {
  const result = weights.map(row => row.slice());
  const row = result[Math.floor(rng.next() * result.length)];
  // Include the bias often so the search can turn a maneuver on or off.
  const column = rng.next() < .36 ? 0 : Math.floor(rng.next() * WIDTH);
  row[column] += (rng.next() * 2 - 1) * step;
  return result;
}

export function driveState(vehicle) {
  const runtime = vehicle.runtime, state = runtime.physicsState;
  return { canBoost: (state === 0 || state === 18) && !runtime.speedSlotDisabled[0] && runtime.speedSlots[0] === 6,
    driftActive: runtime.activeDrift || state === 2, boostActive: state === 3 || state === 4 || state === 10 };
}

export function alterApproach(env, observation, scenario) {
  if (scenario.stock === undefined || env.courseProgress() < 300 || env.vehicle.displaySpeedKmh() < 150 ||
      Math.abs(observation[12]) < .12 || driveState(env.vehicle).boostActive) return null;
  const vehicle = env.vehicle, velocity = vehicle.body.linearVelocity, speed = vehicle.displaySpeedKmh();
  velocity.x *= scenario.speedScale;
  velocity.z *= scenario.speedScale;
  const { speedSlots, speedSlotDisabled } = vehicle.runtime;
  speedSlots.forEach((_, index) => { speedSlots[index] = index < scenario.stock ? 6 : -1; speedSlotDisabled[index] = false; });
  vehicle.state.nitro = scenario.stock;
  return { progress: env.courseProgress(), inputSpeedKmh: speed, speedKmh: speed * scenario.speedScale, stock: scenario.stock };
}

// Bounds continuous drift inputs while the optimizer learns the entry state and hold length.
export function pulseManeuver(base, observation, state, weights, cadence, run) {
  if (run.remaining > 0) {
    run.remaining--;
    return run.direction;
  }
  const decision = chooseManeuver(base, observation, state, weights);
  const isHeldDrift = decision === 3 || decision === 4;
  if (run.recovery > 0) {
    run.recovery--;
    return isHeldDrift ? base : decision;
  }
  if (!isHeldDrift) return decision;
  const curve = observation[12] - observation[8];
  run.direction = Math.abs(curve)>.055 ? (curve<0 ? 3 : 4) : decision;
  run.remaining = cadence.hold-1;
  run.recovery = cadence.recovery;
  return run.direction;
}

export function pulseSeeds(weights) {
  const list=[];
  for(const threshold of [-1.05,-1.25,-1.45,-1.65]) {
    for(const hold of [2,4,6,8]) {
      const candidate=weights.map(row=>row.slice());
      candidate[0]=[threshold,.8,-.48,.12,0,1.1,2,0,.15,.1,-.1,-.3,0,0];
      list.push({weights:candidate,cadence:{hold,recovery:14}});
      const withSpray=candidate.map(row=>row.slice());
      withSpray[1]=[-.06,.32,.75,.35,-.9,-1.9,-1.4,0,.18,.1,-.3,-.3,0,-1];
      list.push({weights:withSpray,cadence:{hold,recovery:23}});
    }
  }
  return list;
}
