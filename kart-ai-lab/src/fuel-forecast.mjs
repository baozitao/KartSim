const distances = [-30, 0, 22, 50, 84, 128, 185, 250, 330, 432, 548];
const sizes = [11, 42, 26, 3];
const bounded = value => Number.isFinite(value) && Math.abs(value) <= 1e6;
const values = (list, size, accept = bounded) => Array.isArray(list) && list.length === size && list.every(accept);

export function validateFuelForecast(model) {
  if (!model || !values(model.mean, sizes[0]) ||
      !values(model.scale, sizes[0], value => bounded(value) && value >= 1e-6) ||
      !values(model.layers, sizes.length - 1, (layer, i) =>
        !!layer && values(layer.bias, sizes[i + 1]) &&
        values(layer.weights, sizes[i + 1], row => values(row, sizes[i])))) {
    throw new Error('无效的前方集气预测模型');
  }
  return { mean: model.mean, scale: model.scale, layers: model.layers.map(({ weights, bias }) => ({ weights, bias })) };
}

function routeSampler(route) {
  const distance = [0];
  for (let i = 1; i < route.length; i++) {
    const from = route[i - 1], to = route[i];
    distance.push(distance.at(-1) + Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]));
  }
  const length = distance.at(-1);
  return position => {
    const d = ((position % length) + length) % length;
    let first = 0, last = distance.length - 1;
    while (last - first > 1) {
      const mid = (last + first) >> 1;
      if (distance[mid] <= d) first = mid;
      else last = mid;
    }
    const span = distance[last] - distance[first];
    const part = span > 0 ? (d - distance[first]) / span : 0;
    const p = route[first], q = route[last];
    return [p[0] + (q[0] - p[0]) * part, p[1] + (q[1] - p[1]) * part];
  };
}

export function createFuelForecast(model, route) {
  const sampleRoad = routeSampler(route);
  return (position, speed, fuel) => {
    const points = distances.map(offset => sampleRoad(position + offset));
    const angles = points.slice(1).map((point, i) => Math.atan2(
      point[0] - points[i][0], point[1] - points[i][1]));
    const input = angles.slice(1).map((angle, i) => {
      const turn = angle - angles[i];
      return Math.atan2(Math.sin(turn), Math.cos(turn));
    });
    input.push(speed / 300, fuel / 3);
    let output = input.map((value, i) => Math.max(-6, Math.min(6, (value - model.mean[i]) / model.scale[i])));
    model.layers.forEach(({ weights, bias }, layer) => {
      output = weights.map((row, j) => {
        const score = row.reduce((sum, weight, i) => sum + weight * output[i], bias[j]);
        return layer === model.layers.length - 1 ? score : Math.tanh(score);
      });
    });
    return Math.max(0, output[1]);
  };
}
