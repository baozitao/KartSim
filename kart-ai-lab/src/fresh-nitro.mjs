export const FRESH_NITRO_MODE='nitro-ppo-v1';
export const CONTINUOUS_NITRO_MODE='nitro-ppo-continuous-v1';
export const usesFreshPolicy=mode=>mode===FRESH_NITRO_MODE||mode===CONTINUOUS_NITRO_MODE;
export const nitroStateSize=32;
export const longDrifts=Object.freeze([
  {action:3,frames:12},{action:4,frames:12},{action:3,frames:24},{action:4,frames:24},
]);
export const boostActions=[5,6,7,16,17];

export function boostedPhysics(state) { return state===3||state===4||state===10; }

export function movementReward({advance,dt,charge,gauge,boostedMs,speedKmh}) {
  if(advance<=0) return 0;
  const realCharge=advance/dt>=.020&&speedKmh>=150 ? Math.min(1,charge/Math.max(gauge,1)) : 0;
  return 1.35*realCharge+.36*boostedMs/1000;
}

export function nitroRank(result) {
  if(!result?.completed) return -Infinity;
  return -result.timeMs/1000-.55*result.collisions+17*result.nitroCoverage-.08*result.longestNitroGapMs/1000;
}

// Generate practice approaches from route geometry rather than track-specific corner instructions.
export function practiceStarts(track, world) {
  const starts=[];
  let section=track.data.firstSection, distance=0;
  do {
    const current=world.sections[section];
    const frames=current.frames;
    for(let index=1;index+3<frames.length;index+=2) {
      const frame=frames[index], ahead=frames[index+3], point=frame.position, forward=frame.forward;
      const turn=Math.atan2(forward.x*ahead.forward.z-forward.z*ahead.forward.x,
        forward.x*ahead.forward.x+forward.z*ahead.forward.z);
      const separation=Math.hypot(ahead.position.x-point.x,ahead.position.z-point.z);
      if(Math.abs(turn)<.17||separation<12||separation>110||Math.abs(forward.y)>.16) continue;
      const ground=world.rayQuery({x:point.x,y:point.y+2,z:point.z},{x:0,y:-6,z:0},false);
      if(!ground||Math.abs(point.y-ground.point.y)>2) continue;
      starts.push({section,completedDistance:distance,position:{x:point.x,y:ground.point.y,z:point.z},
        forward,trainingWindowMs:10500});
    }
    distance+=current.length;
    section=current.outgoing[0].section;
  } while(section!==track.data.firstSection);
  return starts;
}
