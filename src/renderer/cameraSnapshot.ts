import type Camera from '../scene/Camera.js';
// Compare rendering parameters only. Camera names and wrapper identities
// can change on every conversion without changing the view.
export function cameraParameters(camera: Camera) {
  return [camera.projection, camera.fov, camera.near, camera.far, camera.aspect,
    camera.left, camera.right, camera.bottom, camera.top, camera.zoom, camera.fStop,
    camera.focusDistance, camera.sensorHeight, camera.metersPerUnit, ...camera.transform, ...(camera._shutter ?? [])];
}

/** Freeze camera values without rounding Three.js's double-precision matrices. */
export function cameraSnapshot(source: Camera): Camera {
  const copy = source.clone();
  const transform = source.transform;
  copy.transform = transform instanceof Float32Array ? transform.slice() : transform.slice();
  return copy;
}
