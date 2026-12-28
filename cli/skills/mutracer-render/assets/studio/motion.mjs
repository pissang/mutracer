// Starting poses for a first preview. Replace the path or the whole pose function freely.
const maxPitch = Math.PI/2 - .001;
const moves = ['orbit','push','pull','reveal','rise','macro','follow','rack'];

export function cameraMove(T, camera, subject, {
  move = 'orbit', duration = 3, ease = true, yaw = -.55, arc = .95,
  elevation = .25, margin = 1.12, focal = 55, sensorHeight = 24,
  fStop = 0, focus, endFocus, target,
} = {}) {
  if (!moves.includes(move) || !(duration > 0 && focal > 0 && sensorHeight > 0 &&
    Number.isFinite(fStop) && fStop >= 0 && camera.isPerspectiveCamera && camera.aspect > 0 && margin > 0)) {
    throw Error('Invalid camera move or lens.');
  }
  if ((move === 'rack' || endFocus !== undefined) && !(focus?.isObject3D && endFocus?.isObject3D && fStop > 0)) {
    throw Error('A focus pull needs two Three.js objects and positive fStop.');
  }
  const bounds = object => {
    object.updateWorldMatrix(true,false);
    return new T.Box3().setFromObject(object);
  };
  const {center,radius} = bounds(subject).getBoundingSphere(new T.Sphere());
  if (!Number.isFinite(radius) || radius <= 0) throw Error('Frame a subject with nonempty bounds.');
  const half = Math.atan(sensorHeight / (2*focal));
  const fit = margin * radius / Math.sin(Math.min(half, Math.atan(Math.tan(half)*camera.aspect)));
  function depth(mark) {
    const box = bounds(mark);
    if (box.isEmpty()) throw Error('Focus target has no bounds.');
    return box.getCenter(new T.Vector3()).sub(camera.position).dot(camera.getWorldDirection(new T.Vector3()));
  }
  return t => {
    // Reapply the projection on seeks across cuts that share a camera.
    camera.zoom = 1;
    camera.fov = T.MathUtils.radToDeg(2*half);
    camera.near = radius / 1000;
    camera.far = fit*10;
    camera.updateProjectionMatrix();
    const u = T.MathUtils.clamp(t/duration,0,1);
    const p = ease ? u*u*(3-2*u) : u;
    const angle = yaw + (move === 'orbit' ? arc*p : 0);
    const pitch = move === 'rise'
      ? T.MathUtils.clamp(elevation + (p-.5)*.6,-maxPitch,maxPitch)
      : elevation;
    const aim = move === 'follow' ? bounds(subject).getCenter(new T.Vector3()) : (target ?? center).clone();
    const right = new T.Vector3(Math.cos(angle),0,-Math.sin(angle));
    const travel = move === 'reveal' ? 1.6 : move === 'macro' ? .48 : 0;
    const offset = right.multiplyScalar((p-.5)*radius*travel);
    const range = move === 'push' ? 1.4-.4*p : move === 'pull' ? 1+.4*p : move === 'macro' ? .42 : 1;
    const distance = move === 'macro' ? Math.max(fit*range,radius + 2*camera.near) : fit*range;
    camera.position.setFromSphericalCoords(distance,Math.PI/2-pitch,angle).add(aim).add(offset);
    if (move === 'macro') aim.add(offset);
    camera.lookAt(aim);
    camera.updateMatrixWorld();
    const focusDistance = endFocus ? T.MathUtils.lerp(depth(focus),depth(endFocus),p)
      : typeof focus === 'string' ? focus : focus ? depth(focus) : depth(subject);
    camera.userData.mutracerLens = {sensorHeight,fStop,focusDistance};
  };
}
