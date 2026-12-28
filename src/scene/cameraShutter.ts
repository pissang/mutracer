import type {Mat4} from '../types.js';

const rigidTolerance = 1e-5;

function pose(m: Mat4) {
  if (m.length !== 16 || !m.every(Number.isFinite) || m[3] || m[7] || m[11] || m[15] !== 1)
    throw new RangeError('Shutter poses require finite affine camera-to-world matrices.');
  // A rigid right-handed basis has unit axes and X cross Y = Z.
  for (const axis of [0, 4, 8]) {
    if (Math.abs(Math.hypot(m[axis], m[axis+1], m[axis+2])-1) > rigidTolerance)
      throw new RangeError('Shutter poses require unit scale.');
  }
  const dot = m[0]*m[4] + m[1]*m[5] + m[2]*m[6];
  const error = Math.hypot(m[1]*m[6]-m[2]*m[5]-m[8],
    m[2]*m[4]-m[0]*m[6]-m[9], m[0]*m[5]-m[1]*m[4]-m[10]);
  if (Math.abs(dot) > rigidTolerance || error > rigidTolerance)
    throw new RangeError('Shutter poses require rigid transforms.');
  return Array.from(m);
}

// World rotation R(endpoint) * transpose(R(center)). Extract the largest
// quaternion component first to retain precision near both zero and pi.
function relativePose(center: number[], end: number[]) {
  const r = (i: number, j: number) => end[i]*center[j]+end[i+4]*center[j+4]+end[i+8]*center[j+8];
  const trace = r(0,0)+r(1,1)+r(2,2);
  const q = [r(2,1)-r(1,2), r(0,2)-r(2,0), r(1,0)-r(0,1), 1+trace];
  if (trace < 0) {
    const i = [0,1,2].reduce((a,b) => r(a,a) > r(b,b) ? a : b);
    const j = (i+1)%3, k = (i+2)%3;
    q[3] = q[i];
    q[i] = 1+2*r(i,i)-trace;
    q[j] = r(i,j)+r(j,i);
    q[k] = r(i,k)+r(k,i);
  }
  const norm = Math.hypot(...q)*(q[3] < 0 ? -1 : 1);
  return [...q.map(v => v/norm), end[12]-center[12], end[13]-center[13], end[14]-center[14], 1];
}

export function shutterHalfFrames(angle: number) {
  const fullTurn = 360;
  if (!Number.isFinite(angle) || angle < 0 || angle > fullTurn)
    throw new RangeError('Shutter angle must be between 0 and 360 degrees.');
  return angle / (2*fullTurn);
}

export function cameraShutter(world: Mat4, angle: number, poseAt?: (frames: number) => Mat4) {
  const half = shutterHalfFrames(angle);
  if (!half) return;
  if (!poseAt) throw new TypeError('A nonzero shutter angle requires poseAt.');
  const center = pose(world), open = pose(poseAt(-half)), close = pose(poseAt(half));
  if (center.every((v,i) => v === open[i] && v === close[i])) return;
  return new Float32Array([...relativePose(center,open), ...relativePose(center,close)]);
}
