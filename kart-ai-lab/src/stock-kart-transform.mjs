const nextSlot = {1: 2, 3: 0, 4: 5, 6: 2};

function updateTransform(vehicle, now) {
  const {runtime} = vehicle;
  const input = vehicle.consumeKartAnimationInput();
  const transform = runtime.stockKartTransform ??= {slot: 0, enteredAt: now, duration: 666, physics: 0};
  // The seven Black Knight XUN clips have a 666 ms maximum. The local body
  // parameters override the charge and dual-entry clips to 700 ms.
  const enter = (slot, duration = 666, enteredAt = now) => {
    Object.assign(transform, {slot, duration, enteredAt});
  };
  if (input) {
    const {displaySpeedKmh, physicsState, dualMode} = input;
    const charging = displaySpeedKmh > vehicle.tuning.autoChargeLowSpeed || (physicsState > 2 && physicsState < 12);
    if (dualMode === 1 || dualMode === 2) {
      if (charging && transform.slot === 2) enter(4, 700);
    } else if (physicsState !== 10 && (transform.slot === 4 || transform.slot === 5)) {
      enter(6);
    }
    if (charging && (transform.slot === 0 || transform.slot === 3)) enter(1, 700);
    if (!charging && (transform.slot === 1 || transform.slot === 2)) enter(3);
  }
  transform.enteredAt ||= now;
  const next = nextSlot[transform.slot];
  if (next !== undefined && now - transform.enteredAt >= transform.duration) enter(next);
  if (runtime.physicsState === 10 && transform.physics !== 10 && transform.slot < 4) enter(4, 1, 0);
  transform.physics = runtime.physicsState;
  vehicle.setAnimationSlot(transform.slot);
}

export function installStockKartTransform(env) {
  const reset = env.reset.bind(env);
  env.reset = (...args) => {
    const observation = reset(...args);
    const run = env.coordinator.run.bind(env.coordinator);
    env.coordinator.run = (now, input) => {
      const result = run(now, input);
      updateTransform(env.vehicle, env.elapsed);
      return result;
    };
    updateTransform(env.vehicle, 0);
    return observation;
  };
}
