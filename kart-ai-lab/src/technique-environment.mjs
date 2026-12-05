import { ACTIONS, KartEnvironment } from './simulator.mjs';
import { installStockKartTransform } from './stock-kart-transform.mjs';
import { createStockKartInput } from './stock-kart-input.mjs';
import { installNativeStockStart } from './native-stock-start.mjs';

export const STOCK_BLACK_KNIGHT_SETUP = 'cn-stock-v3';
export const NATIVE_GRID_STOCK_SETUP = 'cn-stock-v4';
const stockSetups = ['cn-stock-v1', 'cn-stock-v2', STOCK_BLACK_KNIGHT_SETUP, NATIVE_GRID_STOCK_SETUP];
export const isStockBlackKnightSetup = value => stockSetups.includes(value);
export const usesStockKeys = value => value === STOCK_BLACK_KNIGHT_SETUP || value === NATIVE_GRID_STOCK_SETUP;
export const canUpgradeStockSetup = (from, to) => isStockBlackKnightSetup(to) &&
  (from === undefined || isStockBlackKnightSetup(from) && stockSetups.indexOf(from) < stockSetups.indexOf(to));

export const TECHNIQUE_ACTIONS = Object.freeze([...ACTIONS,
  { name: '左漂移（松油门）', steer: -1, drift: true },
  { name: '右漂移（松油门）', steer: 1, drift: true },
  { name: '左转（松油门）', steer: -1 },
  { name: '右转（松油门）', steer: 1 },
  { name: '喷气左漂', steer: -1, forward: 1, drift: true, boost: true },
  { name: '喷气右漂', steer: 1, forward: 1, drift: true, boost: true },
]);
export const STOCK_KEY_ACTIONS = Object.freeze([...TECHNIQUE_ACTIONS,
  { name: '油门与漂移键，方向回中', steer: 0, forward: 1, drift: true },
].map(action => ({...action, name: action.name.replace(/[左右]/g, direction => direction === '左' ? '右' : '左')})));
export const STOCK_KEYS_ACTION = 'stock-keys-19-v1';
export const HOLD_DRIFT_CENTERED = STOCK_KEY_ACTIONS.length - 1;

export async function createTechniqueEnvironment(config) {
  const env = await KartEnvironment.create(config);
  const nativeKeys = usesStockKeys(config.vehicleSetup);
  const applyInput = nativeKeys ? await createStockKartInput() : null;
  if (isStockBlackKnightSetup(config.vehicleSetup)) {
    if (config.vehicleId !== 1574) throw new Error('原厂物理配置只支持黑骑士迅');
    const {spec} = env.r.bundledVehicleSpecCatalog().lookup(config.vehicleId, 7);
    const {vehicle} = env;
    vehicle.collisionShape.rawHalfWidth = spec.footprintExtent0;
    vehicle.collisionShape.rawHalfLength = spec.footprintExtent1;
    // Chinese param@cn.xml sets 120 and uses the client's default wheel position.
    vehicle.tuning.autoChargeLowSpeed = 120;
    vehicle.tuning.wheelPosition = Math.fround(.8);
    env.signature = {...env.signature, vehicleSetup: config.vehicleSetup,
      dimensions: `stock-${spec.footprintExtent0}x${spec.footprintExtent1}x1`};
    if (config.vehicleSetup === NATIVE_GRID_STOCK_SETUP) await installNativeStockStart(env);
    if (config.vehicleSetup !== 'cn-stock-v1') installStockKartTransform(env);
    if (nativeKeys) env.signature.action = STOCK_KEYS_ACTION;
    env.reset();
  }
  const originalStep = env.step.bind(env);

  // Keep the original 64 ms action path and use the same coordinator for finer inputs.
  env.step = (actionId, frameCount = 4) => {
    if (!nativeKeys && actionId < ACTIONS.length && frameCount === 4) return originalStep(actionId);
    if (env.done) throw new Error('回合结束后必须 reset');
    const a = (nativeKeys ? STOCK_KEY_ACTIONS : TECHNIQUE_ACTIONS)[actionId], v = env.vehicle;
    if (!a || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 64)
      throw new Error('无效技巧动作');
    const beforeCrashes = v.runtime.resultCrashCount;
    const input = applyInput ? applyInput(v, a) : legacyDrivingInput(v, env.previousInput, a);
    env.previousInput = input; env.lastAction = actionId;

    for (let i = 0; i < frameCount; i++) {
      env.now += 16; env.elapsed += 16;
      env.coordinator.run(env.now, input); v.updateModeInventory(); env.recordPose();
      const route = env.world.getRouteState(v);
      if (route.lap > config.laps && env.courseProgress() > env.track.length * config.laps * 0.98) {
        env.done = true; env.reason = 'finished'; break;
      }
    }

    env.steps++;
    const distance = env.courseProgress(), delta = Math.max(-15, Math.min(15, distance - env.previousDistance));
    env.previousDistance = distance;
    if (distance > env.farthest + 1) { env.farthest = distance; env.lastProgressAt = env.elapsed; }
    if (!env.done) {
      const p = v.body.position, corridor = env.corridorDistance();
      if (![p.x, p.y, p.z, v.displaySpeedKmh()].every(Number.isFinite)) env.reason = 'invalid-state';
      else if (corridor.height > 20 || corridor.lateral > 70) env.reason = 'off-track';
      else if (env.elapsed - env.lastProgressAt > 8000) env.reason = 'stuck';
      else if (env.elapsed >= config.maxEpisodeSeconds * 1000) env.reason = 'timeout';
      env.done = !!env.reason;
    }
    let reward = delta * config.progressReward - 0.006 - (v.runtime.resultCrashCount - beforeCrashes) * config.collisionPenalty;
    if (env.done) reward += env.reason === 'finished' ? 20 : -5;
    env.rewardSum += reward;
    if (env.steps % 2 === 0 || env.done) env.record();
    return { observation: env.observe(), reward, done: env.done };
  };
  return env;
}

function legacyDrivingInput(vehicle, previous, action) {
  const input = {forward: action.forward || 0, reverse: action.reverse || 0, steer: action.steer,
    rawSteer: action.steer, steeringInverted: false, rawDriftHeld: !!action.drift,
    derivedDriftHeld: !!action.drift, actionMarkerWord: 0};
  if (input.forward !== previous.forward)
    vehicle.handleDrivingCommand({kind: input.forward ? 'forward-down' : 'forward-up'}, input);
  if (input.rawDriftHeld && (!previous.rawDriftHeld || previous.steer !== input.steer))
    vehicle.handleDrivingCommand({kind: 'drift-start', direction: input.steer}, input);
  if (!input.rawDriftHeld && previous.rawDriftHeld)
    vehicle.handleDrivingCommand({kind: 'drift-stop', active: false}, input);
  if (action.boost) vehicle.handleDrivingCommand({kind: 'use-item-or-booster'}, input);
  return input;
}
