export function validateRacingLine(line) {
  const { length, step, points } = line ?? {};
  if (!Number.isFinite(length) || length < 60 || length > 50000 ||
      !Number.isFinite(step) || step < 1 || step > 20 ||
      !Array.isArray(points) || points.length < 20 || points.length > 5000 ||
      Math.abs(length - step * points.length) > .001 ||
      !points.every(point => Array.isArray(point) && point.length === 2 &&
        point.every(value => Number.isFinite(value) && Math.abs(value) < 100000))) {
    throw new Error('无效的赛道几何走线');
  }
  return { length, step, points };
}

export function createRacingLineProbe(line) {
  const { length, step, points } = line;
  const at = metres => {
    const index = ((metres % length) + length) % length / step;
    const i = Math.floor(index);
    const fraction = index - i;
    const a = points[i % points.length], b = points[(i + 1) % points.length];
    return [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction];
  };

  return env => {
    const distance = env.courseProgress();
    const { body } = env.vehicle;
    const a = at(distance - 6), point = at(distance), b = at(distance + 16);
    const dx = b[0] - a[0], dz = b[1] - a[1], span = Math.hypot(dx, dz) || 1;
    const x = body.position.x - point[0], z = body.position.z - point[1];
    const { linearVelocity } = body;
    return {
      lateral: (x * dz - z * dx) / span,
      sideVelocity: (linearVelocity.x * dz - linearVelocity.z * dx) / span,
    };
  };
}
