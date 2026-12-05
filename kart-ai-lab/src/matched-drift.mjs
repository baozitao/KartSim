import { Random } from './policy.mjs';
import { branchAction, branchFeatures, validateBranchPolicy } from './branch-exit.mjs';

export const MATCHED_DRIFT_MODE='nitro-ppo-paired-v1';

export class NitroProvenance {
  reset(stock=0) {
    this.bottles=Array(stock).fill(null);
    this.quantity=0;
    this.creditedUses=0;
    this.used=0;
    this.freshQuantity=0;
    this.chain=0;
    this.longestChain=0;
    this.driftGaugeCommitted=0;
    this.driftGaugeOverflow=0;
    this.driftGaugeCollisionOverflow=0;
    this.pendingEarnedGauge=0;
    this.passiveGaugeCommitted=0;
    this.nitroBottlesDiscarded=0;
  }

  accumulate(before, amount) {
    this.pendingEarnedGauge=Math.min(this.pendingEarnedGauge,before)+amount;
  }

  commit(amount, pending=amount, earned=pending) {
    const gain=Math.max(0,amount);
    this.driftGaugeCommitted+=gain;
    const overflow=Math.max(0,Math.min(earned,pending)-gain);
    this.driftGaugeOverflow+=overflow;
    this.driftGaugeCollisionOverflow+=Math.max(0,pending-gain-overflow);
    this.pendingEarnedGauge=0;
    this.quantity+=gain;
    this.freshQuantity+=gain;
  }

  consume(total) {
    while(this.used<total) {
      const bottle=this.bottles.shift();
      this.chain=bottle ? (this.chain && bottle.afterUse===this.used ? this.chain+1 : 1) : 0;
      if(bottle) this.creditedUses++;
      this.longestChain=Math.max(this.longestChain,this.chain);
      this.used++;
      this.freshQuantity=0;
    }
  }

  fill(available,gauge) {
    if(!available) this.nitroBottlesDiscarded++;
    if(available) this.bottles.push(this.quantity>=gauge*.05
      ? {afterUse:this.freshQuantity>=gauge*.05 ? this.used : -1} : null);
    this.quantity=0;
    this.freshQuantity=0;
  }

  summary() {
    return {driftBottlesUsed:this.creditedUses,driftNitroChain:this.longestChain,
      driftGaugeCommitted:this.driftGaugeCommitted,driftGaugeOverflow:this.driftGaugeOverflow,
      driftGaugeCollisionOverflow:this.driftGaugeCollisionOverflow,
      passiveGaugeCommitted:this.passiveGaugeCommitted,nitroBottlesDiscarded:this.nitroBottlesDiscarded};
  }
}

export function delayedCredit(grip,drift) {
  const chainGain=(drift.chain??0)-(grip.chain??0);
  if(drift.failed || (chainGain<=0&&drift.driftBottlesUsed<=(grip.driftBottlesUsed??0)) || drift.collisions>grip.collisions ||
      drift.distance<grip.distance+1) return 0;
  return drift.distance-grip.distance+10*(grip.collisions-drift.collisions)+20*Math.max(0,chainGain);
}

const flags=obs=>({held:obs[30]>0,driftActive:obs[31]>0,boostActive:obs[28]>0});
export const driftFeatures=obs=>branchFeatures(obs,flags(obs));
export const chosenDrift=(obs,samples)=>branchAction(obs,flags(obs),samples)?.action;

export function validateMatchedDrift(samples) {
  if(!Array.isArray(samples)||samples.some(sample=>!sample||![3,4,18,19,20,21].includes(sample.action)))
    throw new Error('无效的漂移对照策略');
  validateBranchPolicy(samples.map(sample=>({...sample,action:3})));
}

export function matchedScenarios(seed) {
  const rng=new Random(seed);
  return Array.from({length:3},(_,index)=>{
    const pace=[1,.88,1.10][index];
    return {
      offset:Math.round((rng.next()-.5)*90)/100,
      speedScale:index===0?1:Math.round((pace+(rng.next()-.5)*.12)*100)/100,
      changeAfter:Math.round(600+4500*rng.next()),
      bendThreshold:.10+.06*rng.next(),
      stagger:Math.floor(rng.next()*5),
    };
  });
}
