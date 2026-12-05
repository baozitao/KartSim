import { setImmediate as yieldLoop } from 'node:timers/promises';
import { createRecordedEnvironment } from './recording.mjs';
import { snapshotDrivingState, restoreDrivingState } from './state-race-preview.mjs';
import { wantsInstant } from './state-race-policy.mjs';
import { createFuelForecast, createPaceForecast } from './fuel-forecast.mjs';

export const profileChanges = [
  {},
  { fuel: 13, remaining: .72, wall: 36, overflow: 14, longDriftFrames: 27, horizon: 1440 },
  { fuel: 21, remaining: .78, wall: 50, overflow: 12, longDriftFrames: 32 },
  { fuel: 8, remaining: .92, wall: 48, overflow: 7, longDriftFrames: 28 },
];

export async function createAdaptiveRacePreview(config, plan) {
  const simulated = await createRecordedEnvironment(config);
  simulated.record = () => {};
  simulated.recordPose = () => {};
  let savedFuelModel, forecastFuel;
  let savedPaceModel, forecastPace;

  return async (env, observation, predict, settings, preview, run, cancelled) => {
    const position = env.courseProgress();
    if (position < (run.nextStyleAt ?? 300)) return run.drivingStyle ?? preview;

    const snapshot = snapshotDrivingState(env);
    const provenance = structuredClone(env.nitroProvenance);
    const start = env.elapsed;
    const startCollisions = env.vehicle.runtime.resultCrashCount;
    const fuelModel = preview.fuelForecast;
    if (fuelModel && fuelModel !== savedFuelModel) {
      forecastFuel = createFuelForecast(fuelModel, env.track.route);
      savedFuelModel = fuelModel;
    }
    const paceModel = preview.paceForecast;
    if (paceModel && paceModel !== savedPaceModel) {
      forecastPace = createPaceForecast(paceModel, env.track.route);
      savedPaceModel = paceModel;
    }
    const ahead = fuelModel ? 350 : 310;
    const stride = fuelModel ? 235 : 195;
    const destination = Math.min(env.track.length * config.laps + 15, position + ahead);
    const deadline = start + 8200;
    // Profiles starting from the same snapshot share deterministic input prefixes.
    const forecastCache = { branches: new Map(), leaves: new Map() };
    let best = preview;
    let bestCost = Infinity;

    for (const changes of profileChanges) {
      const style = { ...preview, ...changes };
      restoreDrivingState(simulated, snapshot);
      Object.assign(simulated.nitroProvenance, structuredClone(provenance));
      const branch = { ...run, forecastCache, forecastPath: 0 };
      let obs = observation;

      while (!simulated.done && simulated.courseProgress() < destination && simulated.elapsed < deadline) {
        const [action, frames] = plan(simulated, obs, predict(obs), predict, settings, style, branch);
        const instant = wantsInstant(settings, obs, simulated.vehicle);
        const pathKey = `${branch.forecastPath}:${action}:${frames}:${Number(instant)}`;
        if (!forecastCache.branches.has(pathKey)) forecastCache.branches.set(pathKey, forecastCache.branches.size + 1);
        branch.forecastPath = forecastCache.branches.get(pathKey);
        obs = simulated.step(action, instant, frames, style.startBooster).observation;
        simulated.discardRecording();
      }

      const { vehicle } = simulated;
      const { runtime, state } = vehicle;
      const speed = vehicle.displaySpeedKmh();
      const progress = simulated.courseProgress();
      const finished = simulated.reason === 'finished';
      const reached = finished || (!simulated.done && progress >= destination);
      const duration = Math.max(1, vehicle.tuning.normalBoosterTime);
      const activeFuel = [3, 4, 10].includes(runtime.physicsState) ? state.boostTime * .6 / (duration / 1000) : 0;
      const fuel = state.nitro + vehicle.mainGaugeRatio() + activeFuel;
      const overshoot = finished ? 0 : Math.min(96, (progress - destination) / Math.max(18, speed / 3.6) * 1000);
      const collisions = runtime.resultCrashCount - startCollisions;
      const future = fuelModel && !finished ? forecastFuel(progress, speed, fuel) : 3;
      const dry = Math.max(0, Math.min(1, (2.15 - future) / 1.6));
      const shortage = fuelModel && !finished ? Math.max(0, .68 + 1.12 * dry - fuel) : 0;
      let cost = 24000 - (progress - position);
      if (reached) {
        const time = simulated.elapsed - start - overshoot;
        if (paceModel) {
          const terminalTime = finished ? 0 : forecastPace(progress, speed, fuel);
          cost = time + 120 * collisions + .72 * terminalTime + shortage * (165 + 225 * dry);
        } else {
          cost = time - (fuelModel ? 200 : 240) * fuel - 3 * speed +
            (fuelModel ? 120 : 95) * collisions + shortage * (205 + 330 * dry);
        }
      }

      if (cost < bestCost) {
        bestCost = cost;
        best = style;
      }
      await yieldLoop();
      if (cancelled()) return preview;
    }

    run.drivingStyle = best;
    run.nextStyleAt = position + stride;
    return best;
  };
}
