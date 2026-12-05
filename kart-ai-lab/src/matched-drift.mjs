import { Random } from './policy.mjs';
import { branchAction, branchFeatures, validateBranchPolicy } from './branch-exit.mjs';

export const MATCHED_DRIFT_MODE='nitro-ppo-paired-v1';

export class NitroProvenance {
  reset(stock=0) {
    this.bottles=Array(stock).fill(false);
    this.quantity=0;
    this.creditedUses=0;
    this.used=0;
  }

  commit(amount) { this.quantity+=Math.max(0,amount); }

  consume(total) {
    while(this.used<total) {
      if(this.bottles.shift()) this.creditedUses++;
      this.used++;
    }
  }

  fill(available,gauge) {
    if(available) this.bottles.push(this.quantity>=gauge*.05);
    this.quantity=0;
  }
}

export function delayedCredit(grip,drift) {
  if(drift.failed || drift.driftBottlesUsed<=(grip.driftBottlesUsed??0) || drift.collisions>grip.collisions ||
      drift.distance<grip.distance+1) return 0;
  return drift.distance-grip.distance+10*(grip.collisions-drift.collisions);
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
