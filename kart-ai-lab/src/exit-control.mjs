export const EXIT_DRIVE_MODE='free-drive-exit-v1';
const width=12;
export const emptyExitWeights=()=>Array.from({length:3},()=>Array(width).fill(0));

export function validateExitWeights(weights) {
  if(!Array.isArray(weights)||weights.length!==3||weights.some(row=>!Array.isArray(row)||
      row.length!==width||row.some(value=>!Number.isFinite(value)))) throw new Error('无效的出弯控制权重');
}

export function exitAction(action, observation, state, weights) {
  const left=observation[19], right=observation[23];
  const wallNear=1-Math.min(left,right);
  const features=[1,Math.abs(observation[10]),Math.abs(observation[1]),wallNear,
    (right-left)*wallNear,observation[10],observation[1],observation[0],state.boostActive?1:0,
    state.held||state.driftActive?1:0,1-observation[21],observation[2]];
  const [release, correction, postpone]=weights.map(row=>row.reduce((sum,w,i)=>sum+w*features[i],0));
  const drifting=action===3||action===4;
  const spraying=action>=5&&action<=7;
  const steer=action===1||action===3||action===6 ? -1 : action===2||action===4||action===7 ? 1 : 0;
  const engaged=state.held||state.driftActive||state.recentDrift;
  const corrected=engaged&&correction>.18?1:engaged&&correction<-.18?-1:steer;
  const grip=direction=>direction<0?1:direction>0?2:0;
  if(drifting && release>0) return grip(corrected);
  if(spraying && postpone>0) return grip(corrected);
  if(!engaged || Math.abs(correction)<=.18 || action>=8 || drifting) return action;
  return spraying ? corrected<0?6:corrected>0?7:5 : grip(corrected);
}

export function exitSeeds() {
  const result=[];
  for(const bias of [-.76,-.88,-1.0,-1.16,-1.35]) {
    const release=emptyExitWeights();
    release[0]=[bias,.5,.5,.6,0,0,0,0,.1,0,.35,0];
    result.push(release);
    const postpone=emptyExitWeights();
    postpone[2]=[bias,.8,1,.25,0,0,0,0,0,0,.3,0];
    result.push(postpone);
  }
  for(const scale of [.2,.3,.43,.6]) {
    const correction=emptyExitWeights();
    correction[1][4]=scale;
    result.push(correction);
    const withVehicleMotion=emptyExitWeights();
    withVehicleMotion[1][4]=scale;
    withVehicleMotion[1][5]=.08;
    withVehicleMotion[1][6]=-.12;
    result.push(withVehicleMotion);
  }
  return result;
}

export function mutateExit(weights,rng,scale) {
  const candidate=weights.map(row=>row.slice());
  const row=candidate[Math.floor(rng.next()*candidate.length)];
  const column=Math.floor(rng.next()*width);
  row[column]+=(rng.next()*2-1)*scale;
  return candidate;
}
