export const BRANCH_EXIT_MODE = 'free-drive-branch-v1';
const keys = [0,1,2,3,4,8,9,10,11,12,13,14,15,18,19,20,21,22,23,24];
const widths = [1.4,1.6,1,.45,.8,1,1,1.4,1,1.1,1,.8,.8,.45,.75,.8,1,.8,.75,.45];

export function branchFeatures(observation,state) {
  return [...keys.map((index,i)=>widths[i]*observation[index]),
    state.held?.30:0,state.driftActive?.45:0,state.boostActive?.65:0];
}

export function validateBranchPolicy(samples) {
  if(!Array.isArray(samples)||samples.length>96||samples.some(({features,radius,action,hold}={})=>
    !Array.isArray(features)||features.length!==keys.length+3||features.some(value=>!Number.isFinite(value))||
    !Number.isFinite(radius)||radius<=0||radius>.8||
    !Number.isInteger(action)||action<0||action>11||!Number.isInteger(hold)||hold<1||hold>8))
    throw new Error('无效的出弯分支策略');
}

export function branchAction(observation,state,samples) {
  if(!samples.length) return;
  const current=branchFeatures(observation,state);
  let closest, distance=Infinity;
  for(const sample of samples) {
    let difference=0;
    const limit=Math.min(distance,sample.radius**2);
    for(let i=0;i<current.length&&difference<limit;i++) difference+=(current[i]-sample.features[i])**2;
    if(difference<limit) {closest=sample; distance=difference;}
  }
  return closest;
}

export function compareBranches(previous,next) {
  if(next.collisions>=previous.collisions || next.distance<previous.distance-6) return -Infinity;
  return 4*(previous.collisions-next.collisions)+(next.distance-previous.distance)/24+
    (next.speed-previous.speed)/160;
}
