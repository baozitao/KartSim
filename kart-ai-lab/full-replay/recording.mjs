import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const tickMs = 16;

export function addRecording(race, source, trace, proof, { decodeAction, InputRecorder, INPUT_KEYS, keyMask, ReplaySource, readRace }) {
  const { elapsedMs, actionMs, actions, kart, track } = source;
  const ticks = elapsedMs / tickMs;
  const repeat = actionMs / tickMs;
  if (!Number.isSafeInteger(ticks) || !Number.isSafeInteger(repeat) || repeat < 1 || ticks < 1 ||
      !Array.isArray(actions) || actions.length !== Math.ceil(elapsedMs / actionMs) || source.outcome !== 'finished' ||
      race.participants.length !== 1 || race.metadata.track.id !== track || race.metadata.kart.id !== kart ||
      race.standings[0].raceMs !== elapsedMs || trace.finishMs !== elapsedMs ||
      proof.a.elapsedMs !== elapsedMs || proof.a.outcome !== source.outcome || trace.actionsSha256 !== proof.a.sha256 ||
      trace.telemetry.length !== actions.length) {
    throw Error('录像、动作和集气记录不属于同一场比赛');
  }

  const columns = Object.fromEntries(trace.header.map((name, index) => [name, index]));
  const recorder = new InputRecorder();
  const gauge = trace.telemetry.map((row, index) => {
    const action = actions[index];
    const ratio = row[columns.gauge];
    const bottles = row[columns.nitroBottles];
    const sampleMs = Math.min((index + 1) * actionMs, elapsedMs);
    if (row[columns.elapsedMs] !== sampleMs || row[columns.action] !== action ||
        !Number.isFinite(ratio) || ratio < 0 || !Number.isSafeInteger(bottles) || bottles < 0) {
      throw Error(`第 ${index + 1} 个集气采样与动作记录不匹配`);
    }
    const [steer, accel, drift, boost, exceed] = decodeAction(action);
    recorder.hold(index * repeat, keyMask({
      up: accel === 1, down: accel === 2, left: steer === 1 || steer === 3,
      right: steer === 2 || steer === 3, drift, boost, exceed,
    }));
    // Match the game's gauge display, which saturates when pending drift charge fills the bar.
    return [Math.min(1, ratio), bottles];
  });
  recorder.hold(ticks, 0);

  // Sample the 100 ms KSV poses on the 16 ms physics clock used by the key HUD.
  const playback = new ReplaySource(race);
  const frames = Array.from({ length: ticks + 1 }, (_, tick) => ({
    tick, cars: playback.sample(tick * tickMs / 1000),
  }));
  return readRace({
    ...race,
    metadata: { ...race.metadata, tickMs, ticks },
    frames,
    inputs: { keys: [...INPUT_KEYS], slots: [{ repeat, changes: recorder.changes }] },
    gauge: { sampleMs: actionMs, slots: [gauge] },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [webclone, base, source, trace, proof, output] = process.argv.slice(2);
  const { decodeAction } = await import(`${webclone}/bench/action-space.ts`);
  const { ReplaySource } = await import(`${webclone}/race-viewer/replay-source.mjs`);
  const contract = await import(`${webclone}/race/race-format.mjs`);
  const load = file => JSON.parse(readFileSync(file, 'utf8'));
  const race = addRecording(load(base), load(source), load(trace), load(proof), { ...contract, ReplaySource, decodeAction });
  writeFileSync(output, JSON.stringify(race));
}
