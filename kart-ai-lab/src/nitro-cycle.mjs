export const NITRO_MODE = 'nitro-cycle-v1';

export class NitroCycle {
  elapsed = 0;
  boostedMs = 0;
  gapMs = 0;
  longestGapMs = 0;
  cleanChargeSprays = 0;
  pendingCharge = null;

  frame(timeMs, active) {
    const duration = timeMs - this.elapsed;
    this.elapsed = timeMs;
    if (active) {
      this.boostedMs += duration;
      this.gapMs = 0;
    } else {
      this.gapMs += duration;
      this.longestGapMs = Math.max(this.longestGapMs, this.gapMs);
    }
  }

  charge(timeMs, collisions) {
    this.pendingCharge = { timeMs, collisions };
  }

  spray(timeMs, collisions) {
    const charge = this.pendingCharge;
    this.pendingCharge = null;
    if (charge && timeMs - charge.timeMs <= 2200 && collisions === charge.collisions)
      this.cleanChargeSprays++;
  }

  summary() {
    return { boostedMs: this.boostedMs, nitroCoverage: this.elapsed ? this.boostedMs / this.elapsed : 0,
      longestNitroGapMs: this.longestGapMs, cleanChargeSprays: this.cleanChargeSprays };
  }
}

export function raceScore(result) {
  if (!result.completed) return -Infinity;
  return -result.timeMs / 1000 - 0.4 * result.collisions + 30 * result.nitroCoverage
    - 0.18 * result.longestNitroGapMs / 1000 + 0.35 * result.cleanChargeSprays;
}
