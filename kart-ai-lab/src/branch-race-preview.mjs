import { setImmediate as yieldLoop } from 'node:timers/promises';
import { createRecordedEnvironment } from './recording.mjs';
import { snapshotDrivingState, restoreDrivingState } from './state-race-preview.mjs';
import { wantsInstant } from './state-race-policy.mjs';
import { createFuelForecast, createPaceForecast } from './fuel-forecast.mjs';
import { profileChanges } from './adaptive-race-preview.mjs';

const additionalProfiles = [
  { fuel: 24, remaining: .93, wall: 54, overflow: 19, longDriftFrames: 39, horizon: 1840 },
  { fuel: 10, remaining: .54, wall: 49, overflow: 12, longDriftFrames: 27, horizon: 1248, cooldown: 224 },
];

const capture = (env, observation, run) => ({
  state: snapshotDrivingState(env), provenance: structuredClone(env.nitroProvenance), observation, run: { ...run },
});

export async function createBranchRacePreview(config, plan) {
  const simulated = await createRecordedEnvironment(config);
  simulated.record = () => {};
  simulated.recordPose = () => {};
  const finish = simulated.track.length * config.laps + 15;
  let previousFuel, previousPace, forecastFuel, forecastPace;

  return async (env, observation, predict, stateRace, preview, run, cancelled) => {
    const position = env.courseProgress();
    if (position < (run.nextStyleAt ?? 300)) return run.drivingStyle ?? preview;
    const { branchSearch: settings, fuelForecast, paceForecast } = preview;
    if (fuelForecast !== previousFuel) {
      forecastFuel = createFuelForecast(fuelForecast, simulated.track.route);
      previousFuel = fuelForecast;
    }
    if (paceForecast !== previousPace) {
      forecastPace = createPaceForecast(paceForecast, simulated.track.route);
      previousPace = paceForecast;
    }
    const changes = preview.racingLine
      ? [...profileChanges, additionalProfiles[0], { linePressure: 1.9 }, { ...profileChanges[3], linePressure: 3.2 }]
      : [...profileChanges, ...additionalProfiles];
    const styles = changes.slice(0, settings.styles)
      .map(changes => ({ ...preview, ...changes }));
    const start = env.elapsed;
    const firstDestination = Math.min(finish, position + settings.stride);
    const destination = Math.min(finish, position + settings.lookahead);
    const forecastCache = { branches: new Map(), leaves: new Map() };
    const initial = capture(env, observation, { ...run, forecastCache, forecastPath: 0 });

    const forecast = (parent, style, target, deadline, keepState) => {
      restoreDrivingState(simulated, parent.state);
      Object.assign(simulated.nitroProvenance, structuredClone(parent.provenance));
      const local = { ...parent.run };
      let obs = parent.observation;
      while (!simulated.done && simulated.courseProgress() < target && simulated.elapsed < deadline) {
        const [action, frames] = plan(simulated, obs, predict(obs), predict, stateRace, style, local);
        const instant = wantsInstant(stateRace, obs, simulated.vehicle);
        const key = `${local.forecastPath}:${action}:${frames}:${Number(instant)}`;
        if (!forecastCache.branches.has(key)) forecastCache.branches.set(key, forecastCache.branches.size + 1);
        local.forecastPath = forecastCache.branches.get(key);
        obs = simulated.step(action, instant, frames, style.startBooster).observation;
        simulated.discardRecording();
      }

      const { vehicle } = simulated;
      const { runtime, state } = vehicle;
      const progress = simulated.courseProgress();
      const speed = vehicle.displaySpeedKmh();
      const active = [3, 4, 10].includes(runtime.physicsState)
        ? state.boostTime * .6 / (vehicle.tuning.normalBoosterTime / 1000) : 0;
      const fuel = state.nitro + vehicle.mainGaugeRatio() + active;
      const done = simulated.reason === 'finished';
      const reached = done || (!simulated.done && progress >= target);
      const time = simulated.elapsed - (done ? 0 : Math.min(100, (progress - target) / Math.max(17, speed / 3.6) * 1000));
      let cost = 10000000 - progress;
      if (reached) {
        cost = time;
        if (!done) {
          const future = forecastFuel(progress, speed, fuel);
          const dry = Math.max(0, Math.min(1, (2.15 - future) / 1.6));
          const shortage = Math.max(0, .68 + 1.12 * dry - fuel);
          const fixed = -settings.fuelMs * fuel - speed * 2.8 + shortage * (210 + 320 * dry);
          const learned = .72 * forecastPace(progress, speed, fuel) + shortage * (165 + 225 * dry);
          cost = time + settings.mix * (learned - 3100) + (1 - settings.mix) * fixed + settings.wallMs * runtime.resultCrashCount;
        }
      }
      return { style, done, reached, cost, next: keepState ? capture(simulated, obs, local) : null };
    };

    const first = [];
    for (const style of styles) {
      first.push(forecast(initial, style, firstDestination, start + 6800, true));
      await yieldLoop();
      if (cancelled()) return preview;
    }
    first.sort((a, b) => a.cost - b.cost);
    let selected = first[0].style;
    let bestCost = Infinity;
    for (const branch of first.slice(0, settings.searchWidth)) {
      if (!branch.reached) continue;
      for (const style of branch.done ? [branch.style] : styles) {
        const cost = branch.done ? branch.cost : forecast(branch.next, style, destination, start + 14600, false).cost;
        if (cost < bestCost) {
          bestCost = cost;
          selected = branch.style;
        }
        await yieldLoop();
        if (cancelled()) return preview;
      }
    }
    run.drivingStyle = selected;
    run.nextStyleAt = firstDestination;
    return selected;
  };
}
