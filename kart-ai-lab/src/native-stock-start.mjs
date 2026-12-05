import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { KARTSIM } from './config.mjs';

const countdownFrames = 30;

export async function installNativeStockStart(env) {
  const { placeAtStart, snapStartToGround } = await import(
    pathToFileURL(path.join(KARTSIM, 'client/src/timeattack/start-grid.ts')).href);
  const reset = env.reset.bind(env);

  env.reset = offset => {
    reset(offset);
    const { vehicle, world } = env;
    const stage = {
      host: { getPhysics: () => vehicle, getTrack: () => world, currentPlayerSlot: 0, session: { ghosts: [] } },
      traceGround(origin, direction) {
        const hit = world.rayQuery(origin, direction, false);
        return hit ? { ...hit.point } : undefined;
      },
      snapStartToGround: point => snapStartToGround(stage, point),
      seedGhostStart() {},
    };
    placeAtStart(stage, { slotOffset: () => offset ?? 0 });
    vehicle.setRaceMotionLocked(true);
    env.coordinator = new env.r.NormalRaceCoordinator('training', world, vehicle, undefined,
      { isSoloMode: mode => mode === 'training', isMultiplayerMode: () => false });
    for (let i = 0; i < countdownFrames; i++) {
      env.now += 16;
      env.coordinator.run(env.now, env.previousInput);
    }
    vehicle.setRaceMotionLocked(false);
    vehicle.synchronizeClock(env.now);
    env.previousDistance = env.farthest = env.courseProgress();
    env.reference?.reset();
    env.reference?.locate(vehicle.body.position);
    env.frames = [];
    env.poses = [];
    env.recordPose();
    env.record();
    return env.observe();
  };
}
