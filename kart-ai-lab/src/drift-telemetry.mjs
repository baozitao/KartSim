/** Records actual drift charge separately from the engine's passive speed charge. */
export class DriftTelemetry {
  attempted = 0;
  gain = 0;
  chargedDrifts = 0;
  spraysAfterCharge = 0;
  recent = null;
  wasCharging = false;
  elapsed = 0;
  boostedDriftMs = 0;
  boostedDriftCharge = 0;

  attempt() { this.attempted++; }

  frame(timeMs, collisions, amount, highSpeed, boosted = false, driftVisible = false) {
    if (boosted) {
      if (driftVisible) this.boostedDriftMs += timeMs - this.elapsed;
      this.boostedDriftCharge += amount;
    }
    this.elapsed = timeMs;
    const charging = highSpeed && amount > 0;
    if (charging) {
      if (!this.wasCharging) this.chargedDrifts++;
      this.gain += amount;
      this.recent = { timeMs, collisions };
    }
    this.wasCharging = charging;
  }

  spray(timeMs, collisions) {
    if (this.recent && timeMs-this.recent.timeMs<=2200 && this.recent.collisions===collisions)
      this.spraysAfterCharge++;
    this.recent=null;
  }

  summary() {
    return { driftAttempts:this.attempted, chargedDrifts:this.chargedDrifts,
      measuredDriftCharge:this.gain, measuredDriftSprays:this.spraysAfterCharge,
      boostedDriftMs:this.boostedDriftMs, driftBoostCoverage:this.elapsed ? this.boostedDriftMs/this.elapsed : 0,
      measuredBoostedDriftCharge:this.boostedDriftCharge };
  }
}
