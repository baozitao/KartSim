/** Records actual drift charge separately from the engine's passive speed charge. */
export class DriftTelemetry {
  attempted = 0;
  gain = 0;
  chargedDrifts = 0;
  spraysAfterCharge = 0;
  recent = null;
  wasCharging = false;

  attempt() { this.attempted++; }

  frame(timeMs, collisions, amount, highSpeed) {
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
      measuredDriftCharge:this.gain, measuredDriftSprays:this.spraysAfterCharge };
  }
}
